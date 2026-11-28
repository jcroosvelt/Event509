import { randomBytes } from 'node:crypto';
import { all, one } from './db.js';
import { newId } from './auth.js';
import { notifyUsers } from './push.js';
import { USD_TO_HTG } from './fees.js';

/**
 * Badge de fidélité « Fidèle » : 5 événements différents où la personne est réellement entrée (billet scanné) sur les 12 derniers mois.
 * Il dure 3 mois à partir de la dernière entrée et se renouvelle à chaque nouvel événement : jamais à vie.
 * Avantages : badge visible sur le profil, priorité dans les listes d'attente, rappel avant la fin du badge.
 * Parrainage : quand la personne parrainée entre à son premier événement, les deux gagnent 1 événement bonus pour ce badge.
 */
export const LOYAL_NEEDED = 5;
export const LOYAL_WINDOW_MONTHS = 12;
export const LOYAL_VALID_MONTHS = 3;

/** Événements « comptés » : entrées réelles (billet scanné) et bonus de parrainage. Colonnes : user_id, event_id, at. */
const COUNTED = `(select o.user_id, t.event_id, t.checked_in_at as at
      from tickets t join orders o on o.id = t.order_id
     where t.status = 'used' and t.checked_in_at is not null and o.user_id is not null
   union all
   select user_id, 'bonus:' || id, created_at as at from referral_bonus) c`;
const PER_USER = `select c.user_id, count(distinct c.event_id) as n, max(c.at) as last from ${COUNTED}
     where c.at > now() - interval '${LOYAL_WINDOW_MONTHS} months' group by c.user_id`;

/** Personnes ayant le badge en ce moment (sous-requête SQL : colonne user_id). */
export const LOYAL_USERS_SQL = `select user_id from (${PER_USER}) l where l.n >= ${LOYAL_NEEDED} and l.last + interval '${LOYAL_VALID_MONTHS} months' > now()`;

/** Billet offert : un par période de 3 mois de badge, jusqu'à ce prix (en gourdes). Le coût est payé par l'administration EVENT509. */
export const LOYAL_GIFT_MAX_HTG = 2500;
export const LOYAL_GIFT_MONTHS = 3;

export interface Loyalty { gift: { available: boolean; maxHTG: number; nextAt: string | null }; needed: number; count: number; active: boolean; until: string | null; daysLeft: number | null; remaining: number; bonus: number }

/** État du badge d'une personne : progression, validité, jours restants. */
export async function loyaltyOf(userId: string): Promise<Loyalty> {
  const r = await one<{ n: string; last: Date | null; bonus: string }>(
    `select count(distinct c.event_id) as n, max(c.at) as last, count(distinct c.event_id) filter (where c.event_id like 'bonus:%') as bonus
       from ${COUNTED} where c.user_id = $1 and c.at > now() - interval '${LOYAL_WINDOW_MONTHS} months'`, [userId]);
  const count = Number(r?.n ?? 0);
  let until: Date | null = null;
  if (r?.last) {
    until = new Date(r.last);
    until.setMonth(until.getMonth() + LOYAL_VALID_MONTHS);
  }
  const active = count >= LOYAL_NEEDED && !!until && until.getTime() > Date.now();
  const last = await one<{ at: Date }>(`select created_at as at from loyalty_gifts where user_id = $1 order by created_at desc limit 1`, [userId]);
  let nextAt: Date | null = null;
  if (last) {
    nextAt = new Date(last.at);
    nextAt.setMonth(nextAt.getMonth() + LOYAL_GIFT_MONTHS);
  }
  const ready = !nextAt || nextAt.getTime() <= Date.now();
  return {
    gift: { available: active && ready, maxHTG: LOYAL_GIFT_MAX_HTG, nextAt: nextAt && !ready ? nextAt.toISOString() : null },
    needed: LOYAL_NEEDED, count, active, bonus: Number(r?.bonus ?? 0),
    until: active && until ? until.toISOString() : null,
    daysLeft: active && until ? Math.max(0, Math.ceil((until.getTime() - Date.now()) / 86_400_000)) : null,
    remaining: Math.max(0, LOYAL_NEEDED - count),
  };
}

/** Personnes dont le badge se termine dans 6 à 8 jours (pour les prévenir : un événement de plus le renouvelle). */
export async function loyaltyEnding(): Promise<{ user_id: string; until: Date }[]> {
  return all<{ user_id: string; until: Date }>(
    `select user_id, last + interval '${LOYAL_VALID_MONTHS} months' as until from (${PER_USER}) l
      where l.n >= ${LOYAL_NEEDED} and l.last + interval '${LOYAL_VALID_MONTHS} months' between now() + interval '6 days' and now() + interval '8 days' limit 2000`);
}

// ---------- Parrainage ----------
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(randomBytes(6), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');

/** Code de parrainage personnel (créé à la première demande). */
export async function referralCodeOf(userId: string): Promise<string> {
  const have = await one<{ code: string }>(`select code from member_codes where user_id = $1`, [userId]);
  if (have) return have.code;
  for (let i = 0; i < 5; i++) {
    const code = newCode();
    const r = await one<{ code: string }>(`insert into member_codes (code, user_id) values ($1,$2) on conflict do nothing returning code`, [code, userId]);
    if (r) return r.code;
    const again = await one<{ code: string }>(`select code from member_codes where user_id = $1`, [userId]);
    if (again) return again.code;
  }
  throw new Error('code de parrainage');
}

/**
 * Crédit de parrainage (payé par EVENT509, utilisable sur les billets de la plateforme) :
 *  - 3 invités qui ont payé : 1 000 HTG ; 10 invités qui ont payé : 5 000 HTG au total (4 000 de plus).
 *  - Un invité « a payé » : il a une commande payée d'au moins 500 HTG (jamais un événement gratuit, ni un billet offert, ni une commande réglée
 *    avec du crédit), vieille d'au moins 3 jours, non remboursée, et dont la période de remboursement est close (sinon on pourrait payer, attendre
 *    puis se faire rembourser en gardant le crédit du parrain).
 */
export const REF_TIERS = [{ n: 3, total: 1000 }, { n: 10, total: 5000 }] as const;
export const REF_MIN_HTG = 500;
export const REF_HOLD_DAYS = 3;

/** Nombre d'invités qui ont réellement payé. */
export async function qualifiedInvitees(userId: string): Promise<number> {
  const r = await one<{ n: string }>(
    `select count(*) as n from referrals r where r.referrer_id = $1 and exists (
       select 1 from orders o join events e on e.id = o.event_id where o.user_id = r.referred_id and o.status in ('paid', 'partially_refunded')
         and o.created_at < now() - interval '${REF_HOLD_DAYS} days' and coalesce(o.data->>'loyaltyGift', '') <> 'true'
         and e.start_at - make_interval(days => least(coalesce((e.data->>'refundDays')::int, 30), 30)) < now()
         and (case when o.data->>'currency' = 'USD' then (o.data->>'total')::numeric * ${USD_TO_HTG} else (o.data->>'total')::numeric end) >= ${REF_MIN_HTG})`, [userId]);
  return Number(r?.n ?? 0);
}

export async function creditBalance(userId: string, q?: { query: (sql: string, p: unknown[]) => Promise<{ rows: { n: string | null }[] }> }): Promise<number> {
  const sql = `select (coalesce((select sum(amount_htg) from referral_credits where user_id = $1), 0) - coalesce((select sum(amount_htg) from credit_uses where user_id = $1), 0))::text as n`;
  if (q) return Math.max(0, Number((await q.query(sql, [userId])).rows[0]?.n ?? 0));
  return Math.max(0, Number((await one<{ n: string }>(sql, [userId]))?.n ?? 0));
}

/** Accorde les paliers atteints (une seule fois chacun) et prévient le parrain. */
export async function syncReferralCredits(userId: string): Promise<number> {
  const q = await qualifiedInvitees(userId);
  let prev = 0;
  let granted = 0;
  for (const t of REF_TIERS) {
    if (q >= t.n) {
      const row = await one<{ id: string }>(`insert into referral_credits (id, user_id, milestone, amount_htg) values ($1,$2,$3,$4) on conflict (user_id, milestone) do nothing returning id`, [newId('rc'), userId, t.n, t.total - prev]);
      if (row) {
        granted += t.total - prev;
        await notifyUsers([userId], { title: 'Crédit de parrainage reçu', body: `+${t.total - prev} HTG pour vos billets : ${t.n} invités ont payé.`, url: '/compte', channel: 'updates' }).catch(() => 0);
      }
    }
    prev = t.total;
  }
  return granted;
}

/** Tous les parrains qui ont des invités (tâche quotidienne : un palier peut être atteint sans que le parrain ouvre l'application). */
export async function syncAllReferralCredits(): Promise<number> {
  const rows = await all<{ referrer_id: string }>(`select referrer_id from referrals group by referrer_id having count(*) >= ${REF_TIERS[0].n} limit 2000`);
  let n = 0;
  for (const r of rows) n += await syncReferralCredits(r.referrer_id).catch(() => 0);
  return n;
}

export interface ReferralState { code: string; invited: number; paid: number; referredBy: boolean; credit: number; tiers: { n: number; total: number }[]; minHTG: number }
export async function referralOf(userId: string): Promise<ReferralState> {
  const code = await referralCodeOf(userId);
  await syncReferralCredits(userId);
  const s = await one<{ invited: string }>(`select count(*) as invited from referrals where referrer_id = $1`, [userId]);
  const by = await one(`select 1 from referrals where referred_id = $1`, [userId]);
  return { code, invited: Number(s?.invited ?? 0), paid: await qualifiedInvitees(userId), referredBy: !!by, credit: await creditBalance(userId), tiers: REF_TIERS.map((t) => ({ ...t })), minHTG: REF_MIN_HTG };
}

/** Un compte récent, sans billet utilisé, rattache son parrain (une seule fois, jamais soi-même). Retourne un message d'erreur ou null. */
export async function claimReferral(userId: string, codeRaw: string): Promise<string | null> {
  const code = codeRaw.trim().toUpperCase();
  const owner = await one<{ user_id: string }>(`select user_id from member_codes where code = $1`, [code]);
  if (!owner) return 'Code de parrainage inconnu';
  if (owner.user_id === userId) return 'Vous ne pouvez pas vous parrainer vous-même';
  if (await one(`select 1 from referrals where referred_id = $1`, [userId])) return 'Vous avez déjà un parrain';
  const me = await one<{ created_at: Date }>(`select created_at from users where id = $1`, [userId]);
  if (!me || Date.now() - me.created_at.getTime() > 14 * 86_400_000) return 'Le parrainage est réservé aux nouveaux comptes (14 jours)';
  const used = await one(`select 1 from tickets t join orders o on o.id = t.order_id where o.user_id = $1 and t.status = 'used' limit 1`, [userId]);
  if (used) return 'Le parrainage est réservé aux personnes qui ne sont pas encore venues à un événement';
  await one(`insert into referrals (referred_id, referrer_id, code) values ($1,$2,$3) on conflict do nothing`, [userId, owner.user_id, code]);
  return null;
}
