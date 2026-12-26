import { createHash } from 'node:crypto';
import type { EventItem } from '../../src/types.js';
import { all, db, one, tx, upsert, type Q } from './db.js';
import { billingCurrencyFor } from './fees.js';
import { newId } from './auth.js';
import { sendNoticeEmail } from './mail.js';
import { createPayment, MIN_HTG, ONLINE_METHODS, payConfigured, verifyPayment, type OnlineMethod, type PayStatus } from './pay.js';
import { notifyUsers, organizerUserIds } from './push.js';
import { plainPlace } from './geo.js';
import type { PremiumDeps } from './premium.js';
import type { Ctx } from './routes.js';

/**
 * Boosts façon « Meta Ads » : l'organisateur choisit un objectif, une audience (pays, villes, centres d'intérêt), des
 * emplacements (accueil, explorer, fil), un budget par jour et une durée. Il paie son budget d'avance ; chaque affichage
 * à une personne (au plus un par jour et par campagne) est décompté au tarif « pour 1 000 affichages ». La campagne
 * s'arrête à sa date de fin ou quand le budget est dépensé ; le reste devient un crédit pour un prochain boost.
 */
type Handler = (c: Ctx) => Promise<unknown>;

export const PLACEMENTS = ['home', 'explore', 'feed'] as const;
export type Placement = (typeof PLACEMENTS)[number];
export const OBJECTIVES = ['views', 'sales'] as const;
const PER_PLACEMENT: Record<Placement, number> = { home: 3, explore: 3, feed: 2 };

export interface BoostConfig {
  enabled: boolean;
  /** Prix en HTG pour 1 000 affichages. */
  cpm: number;
  /** Budget minimum par jour, en HTG. */
  minDaily: number;
  maxDays: number;
  /** Nombre maximum de campagnes en cours en même temps. */
  maxActive: number;
}
export const DEFAULT_BOOST: BoostConfig = { enabled: true, cpm: 100, minDaily: 100, maxDays: 30, maxActive: 50 };

export async function getBoostConfig(q?: Q): Promise<BoostConfig> {
  const r = await one<{ value: Partial<BoostConfig> & { packages?: unknown } }>(`select value from settings where key = 'boost'`, [], q);
  const v = r?.value ?? {};
  const num = (x: unknown, d: number) => (typeof x === 'number' && x > 0 ? x : d);
  // Réglages de l'ancien système (formules) : seul « activé » est repris
  const old = Array.isArray(v.packages);
  return { enabled: v.enabled !== false, cpm: num(v.cpm, DEFAULT_BOOST.cpm), minDaily: num(v.minDaily, DEFAULT_BOOST.minDaily), maxDays: num(v.maxDays, DEFAULT_BOOST.maxDays), maxActive: old ? DEFAULT_BOOST.maxActive : num(v.maxActive, DEFAULT_BOOST.maxActive) };
}

export interface Audience { country: string; cities: string[]; interests: string[] }

export function cleanAudience(raw: unknown): Audience {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim().slice(0, 60)).filter(Boolean))].slice(0, 20) : []);
  const country = String(a.country ?? '').toUpperCase();
  return { country: /^[A-Z]{2}$/.test(country) ? country : '', cities: list(a.cities), interests: list(a.interests) };
}

/** La personne (pays, ville, centres d'intérêt connus) fait-elle partie de l'audience ? */
export function inAudience(a: Audience | null, viewer: { country?: string; city?: string; interests: string[] }): boolean {
  if (!a) return true;
  if (a.country && a.country !== (viewer.country ?? '').toUpperCase()) return false;
  if (a.cities.length && !a.cities.some((c) => plainPlace(c) === plainPlace(viewer.city ?? ''))) return false;
  if (a.interests.length && !a.interests.some((i) => viewer.interests.includes(i))) return false;
  return true;
}

interface BoostRow {
  id: string; organizer_id: string; event_id: string; days: number; amount: string; status: 'pending' | 'active' | 'canceled' | 'failed'; method: string;
  created_at: Date; paid_at: Date | null; starts_at: Date | null; ends_at: Date | null; views_at_start: number;
  objective: string | null; audience: Audience | null; placements: Placement[] | null; daily_budget: string | null; budget: string | null; cpm: string | null;
  credit_used: string; impressions: number; clicks: number; spent: string; paused: boolean; settled_at: Date | null;
}
const state = (b: BoostRow) => {
  if (b.status !== 'active') return b.status;
  if (!b.ends_at || b.ends_at.getTime() <= Date.now() || (b.cpm && Number(b.spent) >= Number(b.budget) - 1e-9)) return 'ended';
  return b.paused ? 'paused' : 'active';
};
const RUNNING = `status = 'active' and ends_at > now() and (cpm is null or spent < budget)`;

/** Campagnes en cours ou en attente de paiement (limite du nombre de campagnes simultanées). */
async function slotsUsed(q?: Q) {
  return Number((await one<{ n: string }>(
    `select count(*) as n from event_boosts where (${RUNNING}) or (status = 'pending' and created_at > now() - interval '2 hours')`, [], q))?.n ?? 0);
}

export async function creditOf(orgId: string, q?: Q): Promise<number> {
  return Math.max(0, Math.round(Number((await one<{ n: string }>(`select coalesce(sum(amount), 0) as n from boost_credits where organizer_id = $1`, [orgId], q))?.n ?? 0)));
}

/**
 * Clôture les campagnes finies : ce qui a été payé et pas dépensé devient un crédit boost (une seule fois par campagne).
 * Une campagne jamais payée rend seulement le crédit qu'elle avait réservé.
 */
export async function settleBoosts(orgId?: string): Promise<number> {
  return tx(async (q) => {
    // Paiement en ligne abandonné depuis un jour : la campagne est abandonnée
    await q.query(`update event_boosts set status = 'failed' where status = 'pending' and method <> 'transfer' and created_at < now() - interval '1 day'`);
    const rows = await all<BoostRow>(
      `select * from event_boosts where cpm is not null and settled_at is null and ($1::text is null or organizer_id = $1)
         and (status in ('canceled', 'failed') or (status = 'active' and (ends_at <= now() or spent >= budget)))
       limit 200 for update skip locked`, [orgId ?? null], q);
    for (const b of rows) {
      const paid = Number(b.amount) + Number(b.credit_used);
      const back = Math.floor(b.paid_at ? Math.max(0, paid - Number(b.spent)) : Number(b.credit_used));
      if (back > 0) await q.query(`insert into boost_credits (id, organizer_id, amount, boost_id) values ($1,$2,$3,$4)`, [newId('bc'), b.organizer_id, back, b.id]);
      await q.query(`update event_boosts set settled_at = now() where id = $1`, [b.id]);
    }
    return rows.length;
  });
}

/** Paiement confirmé : le boost démarre tout de suite et l'événement porte sa date de fin (le site la compare à l'heure). */
export async function applyBoostPaid(id: string): Promise<boolean> {
  const b = await tx(async (q) => {
    const row = await one<BoostRow>(
      `update event_boosts set status = 'active', paid_at = now(), starts_at = now(), ends_at = now() + make_interval(days => days),
         views_at_start = coalesce((select (data->>'views')::int from events where id = event_id), 0)
       where id = $1 and status = 'pending' returning *`, [id], q);
    if (!row) return null;
    // Ancienne formule (sans audience) : l'événement porte la date de fin de sa mise en avant
    if (!row.cpm) await q.query(`update events set data = data || jsonb_build_object('boostedUntil', to_char($2::timestamptz at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) where id = $1`, [row.event_id, row.ends_at]);
    return row;
  });
  if (!b) return false;
  try {
    await notifyUsers(await organizerUserIds(b.organizer_id), { title: 'Boost activé', body: `Votre campagne est lancée pour ${b.days} jour(s).`, url: '/organisateur/boosts', channel: 'sales' });
    const owners = await all<{ email: string }>(`select email from users where organizer_id = $1 and team_role = 'admin'`, [b.organizer_id]);
    await Promise.all(owners.map((o) => sendNoticeEmail(o.email, 'Boost activé', 'Boost activé', [`Votre campagne est lancée pour ${b.days} jour(s).`])));
  } catch (e) {
    console.error('[boost] notification', e);
  }
  return true;
}

/** Relit l'état du paiement auprès de la plateforme (jamais cru sur parole) puis l'applique. */
export async function checkBoostPayment(id: string): Promise<PayStatus> {
  const b = await one<{ status: string; method: string }>(`select status, method from event_boosts where id = $1`, [id]);
  if (!b) return 'failed';
  if (b.status === 'active') return 'paid';
  if (b.status !== 'pending' || b.method === 'transfer' || !payConfigured()) return b.status === 'failed' ? 'failed' : 'pending';
  let st: PayStatus;
  try {
    st = await verifyPayment(id);
  } catch (e) {
    console.error('[boost] vérification du paiement', e);
    return 'pending';
  }
  if (st === 'paid') await applyBoostPaid(id);
  else if (st === 'failed') await db().query(`update event_boosts set status = 'failed' where id = $1 and status = 'pending'`, [id]);
  return st;
}

const viewerKey = (c: Ctx) => c.user?.id ?? createHash('sha256').update(`${c.ip ?? ''}|${c.userAgent ?? ''}`).digest('hex').slice(0, 32);

/** Campagnes façon Meta Ads : préparation, diffusion, mesure, crédit, administration. */
export function boostRoutes(h: PremiumDeps): [string, string, Handler][] {
  const { fail, str, admin, org, audit } = h;

  const config: Handler = async (c0) => {
    const c = await getBoostConfig();
    const orgId = c0.user?.organizer_id;
    if (orgId) await settleBoosts(orgId);
    const billingCurrency = billingCurrencyFor(orgId ? (await one<{ c: string | null }>(`select data->>'country' as c from organizers where id = $1`, [orgId]))?.c : null);
    const used = await slotsUsed();
    // L'administration de la plateforme booste ses événements gratuitement
    return { ...c, slotsLeft: Math.max(0, c.maxActive - used), onlinePayment: payConfigured(), billingCurrency, free: c0.user?.role === 'admin', credit: orgId ? await creditOf(orgId) : 0 };
  };

  /** Budget demandé : par jour et durée, vérifiés contre les réglages. */
  const plan = (c: Ctx, cfg: BoostConfig) => {
    const days = Math.floor(Number(c.body.days));
    const daily = Math.round(Number(c.body.daily));
    if (!Number.isFinite(days) || days < 1 || days > cfg.maxDays) fail(422, `Choisissez une durée de 1 à ${cfg.maxDays} jours`);
    if (!Number.isFinite(daily) || daily < cfg.minDaily || daily > 1_000_000) fail(422, `Le budget minimum est de ${cfg.minDaily} HTG par jour`);
    return { days, daily, budget: days * daily };
  };

  /** Estimation : comptes correspondant à l'audience et affichages que le budget peut payer. */
  const estimate: Handler = async (c) => {
    org(c, 'events');
    const cfg = await getBoostConfig();
    const { days, budget } = plan(c, cfg);
    const a = cleanAudience(c.body.audience);
    const rows = await all<{ country: string | null; city: string | null; tastes: unknown }>(
      `select data->>'country' as country, data->>'city' as city, data->'tastes' as tastes from users where status = 'active' limit 20000`);
    const audience = rows.filter((u) => inAudience(a, { country: u.country ?? 'HT', city: u.city ?? '', interests: Array.isArray(u.tastes) ? (u.tastes as string[]) : a.interests })).length;
    const impressions = Math.floor((budget / cfg.cpm) * 1000);
    return { audience, impressions, reach: Math.min(impressions, audience * days), budget };
  };

  const list: Handler = async (c) => {
    const orgId = org(c, 'events');
    await settleBoosts(orgId);
    const rows = await all<BoostRow & { title: string; views: string | null; orders: string; tickets: string }>(
      `select b.*, e.data->>'title' as title, e.data->>'views' as views,
         (select count(*) from orders o where o.event_id = b.event_id and b.starts_at is not null and o.created_at >= b.starts_at and o.status in ('paid', 'partially_refunded')) as orders,
         (select coalesce(sum((it->>'qty')::int), 0) from orders o, jsonb_array_elements(o.data->'items') it where o.event_id = b.event_id and b.starts_at is not null and o.created_at >= b.starts_at and o.status in ('paid', 'partially_refunded')) as tickets
       from event_boosts b join events e on e.id = b.event_id where b.organizer_id = $1 order by b.created_at desc limit 100`, [orgId]);
    return rows.map((r) => ({
      id: r.id, eventId: r.event_id, event: r.title, days: r.days, amount: Number(r.amount), state: state(r), method: r.method === 'transfer' ? 'transfer' : 'online',
      createdAt: r.created_at.toISOString(), startsAt: r.starts_at?.toISOString() ?? null, endsAt: r.ends_at?.toISOString() ?? null,
      campaign: !!r.cpm, objective: r.objective ?? 'views', audience: r.audience ?? { country: '', cities: [], interests: [] }, placements: r.placements ?? [],
      daily: Number(r.daily_budget ?? 0), budget: Number(r.budget ?? r.amount), spent: Math.round(Number(r.spent) * 100) / 100, impressions: r.impressions, clicks: r.clicks,
      views: r.starts_at ? Math.max(0, Number(r.views ?? 0) - r.views_at_start) : 0, orders: Number(r.orders), tickets: Number(r.tickets),
    }));
  };

  const create: Handler = async (c) => {
    const orgId = org(c, 'events');
    const cfg = await getBoostConfig();
    if (!cfg.enabled) fail(403, 'Le boost n’est pas disponible pour le moment');
    const { days, daily, budget } = plan(c, cfg);
    const objective = (OBJECTIVES as readonly string[]).includes(str(c.body.objective, 10)) ? str(c.body.objective, 10) : 'views';
    const placements = PLACEMENTS.filter((p) => Array.isArray(c.body.placements) && (c.body.placements as unknown[]).includes(p));
    if (!placements.length) fail(422, 'Choisissez au moins un emplacement');
    const audience = cleanAudience(c.body.audience);
    const ev = await one<{ id: string; data: EventItem }>(`select id, data from events where id = $1 and organizer_id = $2`, [str(c.body.eventId, 60), orgId]);
    if (!ev) fail(404, 'Événement introuvable');
    if (ev!.data.status !== 'published') fail(409, 'Seul un événement publié peut être boosté');
    if (ev!.data.private === true) fail(409, 'Un événement privé ne peut pas être boosté (il n’apparaît pas dans les listes).');
    if (ev!.data.end < new Date().toISOString().slice(0, 16)) fail(409, 'Cet événement est terminé');
    await settleBoosts(orgId);
    const free = c.user?.role === 'admin';
    const method = str(c.body.method, 20) || 'moncash';
    const id = `bo_${newId('b').slice(2)}`;
    const { amount, online, credit } = await tx(async (q) => {
      // Une seule campagne à la fois par événement ; le crédit ne peut pas être utilisé deux fois
      await q.query(`select pg_advisory_xact_lock(hashtext($1))`, [`boost:${orgId}`]);
      if (await one(`select 1 from event_boosts where event_id = $1 and ((${RUNNING}) or (status = 'pending' and created_at > now() - interval '2 hours'))`, [ev!.id], q))
        fail(409, 'Cet événement a déjà un boost en cours ou en attente de paiement');
      if (!free && (await slotsUsed(q)) >= cfg.maxActive) fail(409, 'Toutes les places de boost sont occupées pour le moment : réessayez dans quelques jours');
      const credit = free ? 0 : Math.min(budget, await creditOf(orgId, q));
      const amount = free ? 0 : budget - credit;
      const online = payConfigured() && amount >= MIN_HTG;
      if (online && !ONLINE_METHODS.includes(method)) fail(422, 'Moyen de paiement invalide');
      await q.query(
        `insert into event_boosts (id, organizer_id, event_id, days, amount, status, method, objective, audience, placements, daily_budget, budget, cpm, credit_used)
         values ($1,$2,$3,$4,$5,'pending',$6,$7,$8,$9,$10,$11,$12,$13)`,
        [id, orgId, ev!.id, days, amount, online ? method : 'transfer', objective, JSON.stringify(audience), placements, daily, budget, cfg.cpm, credit]);
      if (credit > 0) await q.query(`insert into boost_credits (id, organizer_id, amount, boost_id) values ($1,$2,$3,$4)`, [newId('bc'), orgId, -credit, id]);
      return { amount, online, credit };
    });
    if (amount <= 0) {
      await applyBoostPaid(id);
      return { id, paid: true, credit };
    }
    if (!online) return { id, paid: false, manual: true, credit };
    try {
      const p = await createPayment({ reference: id, amountHtg: Math.round(amount), method: method as OnlineMethod });
      return { id, paid: false, payUrl: p.url, credit };
    } catch (e) {
      console.error('[boost] paiement', e);
      await db().query(`update event_boosts set status = 'failed' where id = $1`, [id]);
      await settleBoosts(orgId);
      fail(502, 'Le paiement en ligne est momentanément indisponible. Réessayez dans un instant.');
    }
    return null;
  };

  const own = async (c: Ctx) => {
    const orgId = org(c, 'events');
    const r = await one<BoostRow>(`select * from event_boosts where id = $1 and organizer_id = $2`, [c.params.id, orgId]);
    if (!r) fail(404, 'Boost introuvable');
    return r!;
  };
  const pause: Handler = async (c) => {
    const b = await own(c);
    if (b.status !== 'active') fail(409, 'Cette campagne n’est pas en cours');
    await db().query(`update event_boosts set paused = $2 where id = $1`, [b.id, c.body.paused === true]);
    return { paused: c.body.paused === true };
  };
  /** Arrêt par l'organisateur : ce qui n'est pas dépensé devient un crédit. */
  const stop: Handler = async (c) => {
    const b = await own(c);
    if (!b.cpm || !['pending', 'active'].includes(b.status)) fail(409, 'Cette campagne ne peut pas être arrêtée');
    await db().query(`update event_boosts set status = 'canceled', ends_at = case when status = 'active' then now() else ends_at end where id = $1 and status in ('pending', 'active')`, [b.id]);
    await settleBoosts(b.organizer_id);
    return { credit: await creditOf(b.organizer_id) };
  };

  // ---------- Diffusion (tout le monde) ----------

  /** Événements sponsorisés à montrer à cette personne à cet emplacement ; chaque affichage nouveau du jour est décompté. */
  const serve: Handler = async (c) => {
    const placement = str(c.body.placement, 10) as Placement;
    if (!PLACEMENTS.includes(placement)) fail(422, 'Emplacement invalide');
    await h.rateLimit?.(`ads:${c.ip ?? 'x'}`, 600, 10);
    const viewer = { country: str(c.body.country, 2) || c.geo?.country, city: str(c.body.city, 60) || c.geo?.city, interests: cleanAudience({ interests: c.body.interests }).interests };
    // L'application n'envoie pas les centres d'intérêt : on prend les catégories des billets du compte connecté
    if (!viewer.interests.length && c.user) {
      const bought = await all<{ c: string }>(
        `select distinct jsonb_array_elements_text(case when jsonb_typeof(e.data->'categories') = 'array' then e.data->'categories' else '[]'::jsonb end) as c
           from orders o join events e on e.id = o.event_id where o.user_id = $1`, [c.user.id]);
      viewer.interests = bought.map((x) => x.c);
    }
    const key = viewerKey(c);
    const day = new Date().toISOString().slice(0, 10);
    const rows = await all<BoostRow & { today: string }>(
      `select b.*, coalesce((select count(*) from boost_views v where v.boost_id = b.id and v.day = $2), 0) * b.cpm / 1000 as today
         from event_boosts b join events e on e.id = b.event_id
        where b.status = 'active' and not b.paused and b.ends_at > now() and b.cpm is not null and b.spent < b.budget and $1 = any(b.placements)
          and e.data->>'status' = 'published' and coalesce(e.data->>'private', 'false') <> 'true' and e.data->>'end' >= $3
        limit 500`, [placement, day, new Date().toISOString().slice(0, 16)]);
    const items: { id: string; eventId: string; objective: string }[] = [];
    // Les campagnes qui ont le moins dépensé aujourd'hui passent d'abord (budget réparti sur la journée)
    for (const b of rows.sort((x, y) => Number(x.today) / Number(x.daily_budget) - Number(y.today) / Number(y.daily_budget))) {
      if (items.length >= PER_PLACEMENT[placement]) break;
      if (!inAudience(b.audience, viewer)) continue;
      // L'équipe qui annonce voit sa campagne sans la payer
      const mine = !!c.user && c.user.organizer_id === b.organizer_id;
      if (!mine && Number(b.today) >= Number(b.daily_budget)) continue;
      if (!mine) {
        const added = await db().query(`insert into boost_views (boost_id, day, viewer) values ($1,$2,$3) on conflict do nothing`, [b.id, day, key]);
        if (added.rowCount) await db().query(`update event_boosts set impressions = impressions + 1, spent = least(budget, spent + cpm / 1000) where id = $1`, [b.id]);
      }
      items.push({ id: b.id, eventId: b.event_id, objective: b.objective ?? 'views' });
    }
    return { items };
  };

  /** Clic sur une carte sponsorisée : compté une fois par personne et par jour, seulement après un affichage. */
  const click: Handler = async (c) => {
    await h.rateLimit?.(`adclick:${c.ip ?? 'x'}`, 120, 10);
    const hit = await db().query(`update boost_views set clicked = true where boost_id = $1 and day = $2 and viewer = $3 and not clicked`, [c.params.id, new Date().toISOString().slice(0, 10), viewerKey(c)]);
    if (hit.rowCount) await db().query(`update event_boosts set clicks = clicks + 1 where id = $1`, [c.params.id]);
    return null;
  };

  const check: Handler = async (c) => ({ status: await checkBoostPayment(c.params.id) });

  // ---------- Administration ----------

  const adminList: Handler = async (c) => {
    admin(c);
    await settleBoosts();
    const rows = await all<BoostRow & { title: string; org: string }>(
      `select b.*, e.data->>'title' as title, o.data->>'name' as org from event_boosts b join events e on e.id = b.event_id join organizers o on o.id = b.organizer_id
       order by (b.status = 'pending') desc, b.created_at desc limit 200`);
    return {
      config: await getBoostConfig(),
      items: rows.map((r) => ({ id: r.id, event: r.title, organization: r.org, days: r.days, amount: Number(r.amount), budget: Number(r.budget ?? r.amount), spent: Math.round(Number(r.spent) * 100) / 100, impressions: r.impressions, clicks: r.clicks, state: state(r), method: r.method === 'transfer' ? 'transfer' : 'online', createdAt: r.created_at.toISOString(), endsAt: r.ends_at?.toISOString() ?? null })),
    };
  };

  const saveConfig: Handler = async (c) => {
    admin(c);
    const b = c.body as Partial<BoostConfig>;
    const int = (v: unknown, d: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(Number(v) || d)));
    const next: BoostConfig = {
      enabled: b.enabled !== false, cpm: int(b.cpm, DEFAULT_BOOST.cpm, 1, 100_000), minDaily: int(b.minDaily, DEFAULT_BOOST.minDaily, 1, 100_000),
      maxDays: int(b.maxDays, DEFAULT_BOOST.maxDays, 1, 90), maxActive: int(b.maxActive, DEFAULT_BOOST.maxActive, 1, 500),
    };
    await upsert('settings', { key: 'boost', value: next });
    await audit(c, 'Réglages du boost modifiés', `${next.cpm} HTG / 1000 affichages, minimum ${next.minDaily} HTG par jour`);
    return next;
  };

  const confirm: Handler = async (c) => {
    admin(c);
    if (!(await applyBoostPaid(c.params.id))) fail(409, 'Ce boost n’est plus en attente de paiement');
    await audit(c, 'Paiement de boost confirmé', c.params.id);
    return null;
  };

  const cancel: Handler = async (c) => {
    admin(c);
    const r = await one<BoostRow>(`update event_boosts set status = 'canceled', ends_at = case when status = 'active' then now() else ends_at end where id = $1 and status in ('pending', 'active') returning *`, [c.params.id]);
    if (!r) fail(404, 'Boost introuvable');
    // Plus de boost : l'événement n'est plus mis en avant (sauf s'il en a un autre en cours)
    await db().query(`update events set data = data - 'boostedUntil' where id = $1 and not exists (select 1 from event_boosts where event_id = $1 and status = 'active' and ends_at > now() and cpm is null)`, [r!.event_id]);
    await settleBoosts(r!.organizer_id);
    await audit(c, 'Boost annulé', c.params.id);
    return null;
  };

  return [
    ['GET', '/boost/config', config],
    ['POST', '/boost/payments/:id/check', check],
    ['GET', '/org/boosts', list],
    ['POST', '/org/boosts', create],
    ['POST', '/org/boosts/estimate', estimate],
    ['POST', '/org/boosts/:id/pause', pause],
    ['POST', '/org/boosts/:id/stop', stop],
    ['POST', '/ads/serve', serve],
    ['POST', '/ads/:id/click', click],
    ['GET', '/admin/boosts', adminList],
    ['PUT', '/admin/boost/config', saveConfig],
    ['POST', '/admin/boosts/:id/confirm', confirm],
    ['POST', '/admin/boosts/:id/cancel', cancel],
  ];
}
