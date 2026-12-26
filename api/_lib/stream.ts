import type { EventItem, IssuedTicket } from '../../src/types.js';
import { all, db, one } from './db.js';
import { shortName } from './community.js';
import { cleanText } from './social.js';
import { cameraAccess, startRelay, stopRelay, studioAvailable } from './studio.js';
import { createInput, getInput, hasSignal, inputUsable, lastRecording, livePlayback, playbackUrl, regieAvailable, rotateInput } from './regie.js';
import { notifyUsers } from './push.js';
import type { Ctx, UserRow } from './routes.js';

/**
 * Direct en ligne d'un événement : accès réservé aux billets « en ligne », nombre de spectateurs, chat et réactions.
 * - L'adresse de la vidéo ne sort que d'ici, et seulement pour une personne qui a un billet en ligne payé (ou l'équipe).
 * - Un billet = un écran à la fois : ouvrir le direct sur un écran de plus coupe le plus ancien (compte partagé).
 * - Pas de connexion permanente sur Vercel : l'écran envoie un « battement » toutes les quelques secondes (présence + nouveaux messages),
 *   plus espacé quand il y a beaucoup de monde.
 */
type Handler = (c: Ctx) => Promise<unknown>;
export interface StreamDeps {
  fail: (status: number, message: string, code?: string) => never;
  str: (v: unknown, max?: number) => string;
  auth: (c: Ctx) => UserRow;
  rateLimit: (key: string, max: number, windowMinutes: number) => Promise<void>;
  visibleEvent: (c: Ctx, idOrSlug: string) => Promise<EventItem>;
  /** Heure locale (Haïti) d'un événement en millisecondes comparables entre elles. */
  localMs: (iso: string) => number;
  canManage: (u: UserRow, ev: EventItem) => boolean;
}

/** Le direct s'ouvre un quart d'heure avant l'heure annoncée (salle d'attente, réglage du son). */
const EARLY_MS = 15 * 60_000;
/** Un écran compte comme spectateur s'il s'est manifesté depuis moins de 45 s. */
const PRESENT = `interval '45 seconds'`;
export const REACTIONS = ['❤️', '🔥', '👏', '😂', '🎉'] as const;

/** Ce type de billet donne-t-il accès au direct ? Événement seulement en ligne ou ancien billet sans précision : oui. */
export function givesOnline(ev: EventItem, ticketTypeId: string) {
  if (!ev.online) return false;
  const tt = ev.tickets.find((x) => x.id === ticketTypeId);
  return !!tt && (!ev.venue || tt.access !== 'venue');
}
/** Types de billets comptés à l'entrée : tous, sauf « en ligne seulement » d'un événement hybride. */
export const doorTypes = (ev: EventItem) => ev.tickets.filter((t) => !ev.venue || t.access !== 'online').map((t) => t.id);
/** Contrôle d'entrée : un billet « en ligne seulement » d'un événement hybride n'ouvre pas la porte (alias `t` et `e`). */
export const NOT_ONLINE_ONLY_SQL = `not (jsonb_typeof(e.data->'venue') = 'object' and exists (
  select 1 from jsonb_array_elements(e.data->'tickets') tt where tt->>'id' = t.data->>'ticketTypeId' and tt->>'access' = 'online'))`;

/** Application Android EVENT509 : ses appels viennent de Dart, ses pages web intégrées s'annoncent « EVENT509App ». */
export const fromApp = (userAgent?: string) => /^Dart\/|EVENT509App/.test(userAgent ?? '');
/** Un direct Zoom se regarde seulement dans l'application (la page web de Zoom laisserait copier la réunion). */
export function isZoom(url: string) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return ['zoom.us', 'zoom.com'].some((d) => h === d || h.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

export const isTeam = (u: UserRow | null, ev: EventItem) => !!u && (u.role === 'admin' || (!!u.organizer_id && u.organizer_id === ev.organizerId));

/** Billets de la personne qui donnent accès au direct (titulaire, ou acheteur dont le billet n'a pas été transféré). */
export async function onlineTickets(u: UserRow, ev: EventItem): Promise<IssuedTicket[]> {
  const rows = await all<{ status: IssuedTicket['status']; data: IssuedTicket }>(
    `select t.status, t.data from tickets t where t.event_id = $1 and t.status in ('valid', 'used')
       and (lower(t.owner_email) = $2 or t.order_id in (select id from orders where user_id = $3 and event_id = $1 and status in ('paid', 'partially_refunded')))`,
    [ev.id, (u.email ?? '').toLowerCase(), u.id]);
  return rows.map((r) => ({ ...r.data, status: r.status })).filter((t) => givesOnline(ev, t.ticketTypeId));
}

interface StreamRow { state: 'live' | 'ended' | null; started_at: Date | null; chat_on: boolean; slow_seconds: number; replay: boolean; pinned: string | null; reactions: Record<string, number>; peak: number; input_id: string | null }
const DEFAULT_ROW: StreamRow = { state: null, started_at: null, chat_on: true, slow_seconds: 0, replay: false, pinned: null, reactions: {}, peak: 0, input_id: null };
const streamRow = async (id: string) => (await one<StreamRow>(`select state, started_at, chat_on, slow_seconds, replay, pinned, reactions, peak, input_id from event_streams where event_id = $1`, [id])) ?? DEFAULT_ROW;

export function streamRoutes(h: StreamDeps): [string, string, Handler][] {
  const { fail, str, auth, rateLimit, visibleEvent, localMs, canManage } = h;
  const nowLocal = () => Date.parse(`${new Date().toLocaleString('sv-SE', { timeZone: 'America/Port-au-Prince' }).replace(' ', 'T')}Z`);

  type Status = 'upcoming' | 'live' | 'ended';
  /** L'organisateur peut démarrer ou arrêter à la main ; sinon le direct suit les horaires annoncés. */
  function statusOf(ev: EventItem, s: StreamRow): Status {
    if (ev.status !== 'published' || s.state === 'ended') return 'ended';
    if (s.state === 'live') return 'live';
    const now = nowLocal();
    return now < localMs(ev.start) ? 'upcoming' : now < localMs(ev.end) ? 'live' : 'ended';
  }
  /** La vidéo est-elle ouverte aux spectateurs maintenant ? */
  const isOpen = (ev: EventItem, s: StreamRow, st: Status) => st === 'live' || (st === 'upcoming' && nowLocal() >= localMs(ev.start) - EARLY_MS) || (st === 'ended' && s.replay && ['published', 'ended'].includes(ev.status));

  const viewers = async (id: string) => Number((await one<{ n: string }>(`select count(*) as n from stream_viewers where event_id = $1 and seen_at > now() - ${PRESENT}`, [id]))?.n ?? 0);

  /** Lien de la vidéo : celui saisi par l'organisateur, ou le flux signé de la régie. */
  async function videoUrl(ev: EventItem, s: StreamRow, status: Status) {
    if (!ev.online!.regie) return ev.online!.url;
    if (!s.input_id || !regieAvailable()) return undefined;
    try {
      const uid = status === 'ended' && s.replay ? await lastRecording(s.input_id) : await livePlayback(s.input_id);
      return uid ? await playbackUrl(uid) : undefined;
    } catch (e) {
      console.error('[direct] régie', e);
      return undefined;
    }
  }
  async function streamEvent(c: Ctx) {
    const ev = await visibleEvent(c, c.params.id!);
    if (!ev.online) fail(404, 'Cet événement n’a pas de direct en ligne');
    return ev;
  }
  /** Droit de regarder ; les écritures (chat, réactions) passent aussi par ici. */
  async function access(c: Ctx) {
    const u = auth(c);
    const ev = await streamEvent(c);
    const team = isTeam(u, ev);
    const tickets = team ? [] : await onlineTickets(u, ev);
    if (!team && !tickets.length) fail(403, 'Il faut un billet en ligne pour regarder ce direct', 'no_ticket');
    return { u, ev, team, tickets };
  }

  /** État public du direct (bouton de la page de l'événement) ; l'adresse de la vidéo n'est jointe que pour qui a le droit de regarder. */
  const getStream: Handler = async (c) => {
    const ev = await streamEvent(c);
    const s = await streamRow(ev.id);
    const status = statusOf(ev, s);
    const team = isTeam(c.user, ev);
    const canWatch = team || (!!c.user && (await onlineTickets(c.user, ev)).length > 0);
    const open = isOpen(ev, s, status);
    const appOnly = !team && !ev.online!.regie && isZoom(ev.online!.url) && !fromApp(c.userAgent);
    const url = canWatch && (open || team) && !appOnly ? await videoUrl(ev, s, status) : undefined;
    return {
      status, open, startsIn: localMs(ev.start) - nowLocal(), viewers: await viewers(ev.id), canWatch, replay: s.replay,
      // Les billets en vente qui donnent accès au direct (bouton « Acheter un billet en ligne »)
      onlineTicketIds: ev.tickets.filter((t) => givesOnline(ev, t.id)).map((t) => t.id),
      ...(canWatch ? { chatOn: s.chat_on, slow: s.slow_seconds, pinned: s.pinned, reactions: s.reactions, team, manage: !!c.user && canManage(c.user, ev), platform: ev.online!.platform } : {}),
      ...(url ? { url } : {}),
      ...(appOnly ? { appOnly } : {}),
      ...(team ? { peak: s.peak, state: s.state, regie: !!ev.online!.regie, studio: !!ev.online!.regie && studioAvailable() } : {}),
    };
  };

  /** Battement d'un écran : présence, un écran par billet, nouveaux messages, messages retirés, réglages. */
  const pulse: Handler = async (c) => {
    const { u, ev, team, tickets } = await access(c);
    const device = str(c.body.device, 40);
    if (!/^[\w-]{8,40}$/.test(device)) fail(422, 'Écran invalide');
    const after = Math.max(0, Math.floor(Number(c.body.after) || 0));
    const s = await streamRow(ev.id);
    const status = statusOf(ev, s);
    const open = isOpen(ev, s, status);
    if (open || team) {
      // Un écran revenu après une absence reprend sa place comme s'il arrivait
      await db().query(
        `insert into stream_viewers (event_id, user_id, device) values ($1,$2,$3)
         on conflict (event_id, user_id, device) do update set started_at = case when stream_viewers.seen_at < now() - ${PRESENT} then now() else stream_viewers.started_at end, seen_at = now()`, [ev.id, u.id, device]);
      if (!team) {
        const newer = Number((await one<{ n: string }>(
          `select count(*) as n from stream_viewers v, (select started_at from stream_viewers where event_id = $1 and user_id = $2 and device = $3) me
            where v.event_id = $1 and v.user_id = $2 and v.device <> $3 and v.seen_at > now() - ${PRESENT} and (v.started_at, v.device) > (me.started_at, $3)`, [ev.id, u.id, device]))?.n ?? 0);
        if (newer >= tickets.length) {
          await db().query(`delete from stream_viewers where event_id = $1 and user_id = $2 and device = $3`, [ev.id, u.id, device]);
          fail(409, 'Le direct est ouvert sur un autre appareil', 'stream_elsewhere');
        }
        // Regarder le direct utilise le billet en ligne : il ne peut plus être remboursé, revendu ni transféré ensuite.
        // Un billet « les deux » n'est pas touché : il doit encore pouvoir ouvrir la porte.
        if (status === 'live') {
          const own = tickets.filter((t) => !ev.venue || ev.tickets.find((x) => x.id === t.ticketTypeId)?.access === 'online');
          const missing = Math.min(newer + 1, own.length) - own.filter((t) => t.status === 'used').length;
          const ids = own.filter((t) => t.status === 'valid').slice(0, Math.max(0, missing)).map((t) => t.id);
          if (ids.length) await db().query(
            `update tickets set status = 'used', checked_in_at = now(), data = data || jsonb_build_object('status', 'used', 'checkedInAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'checkedInByName', 'Direct en ligne')
              where id = any($1) and status = 'valid'`, [ids]);
        }
      }
    }
    const n = await viewers(ev.id);
    if (n > s.peak) await db().query(`insert into event_streams (event_id, peak) values ($1,$2) on conflict (event_id) do update set peak = greatest(event_streams.peak, excluded.peak)`, [ev.id, n]);
    const rows = await all<{ id: string; user_id: string; body: string; staff: boolean; created_at: Date; name: string | null; avatar: string | null }>(
      `select m.id, m.user_id, m.body, m.staff, m.created_at, u.data->>'name' as name, u.data->>'avatarUrl' as avatar
         from stream_messages m join users u on u.id = m.user_id
        where m.event_id = $1 and m.id > $2 and m.hidden_at is null and m.user_id not in (select blocked_id from user_blocks where blocker_id = $3)
        order by m.id desc limit 60`, [ev.id, after, u.id]);
    const removed = after ? await all<{ id: string }>(`select id from stream_messages where event_id = $1 and hidden_at > now() - interval '2 minutes'`, [ev.id]) : [];
    if (Math.random() < 0.002) await db().query(`delete from stream_viewers where seen_at < now() - interval '1 day'`);
    return {
      status, open, viewers: n, chatOn: s.chat_on, slow: s.slow_seconds, pinned: s.pinned, reactions: s.reactions,
      messages: rows.reverse().map((m) => ({ id: Number(m.id), name: shortName(m.name ?? ''), avatarUrl: m.avatar || undefined, body: m.body, staff: m.staff, at: m.created_at.toISOString(), mine: m.user_id === u.id })),
      removed: removed.map((r) => Number(r.id)),
      next: n < 200 ? 3000 : n < 1000 ? 6000 : 10_000,
    };
  };

  /** Fermeture de la page : le compteur baisse tout de suite. */
  const leave: Handler = async (c) => {
    const u = auth(c);
    const ev = await streamEvent(c);
    await db().query(`delete from stream_viewers where event_id = $1 and user_id = $2 and device = $3`, [ev.id, u.id, str(c.body.device, 40)]);
    return null;
  };

  const say: Handler = async (c) => {
    const { u, ev, team } = await access(c);
    const s = await streamRow(ev.id);
    if (!isOpen(ev, s, statusOf(ev, s)) && !team) fail(409, 'Le chat est fermé');
    if (statusOf(ev, s) === 'ended' && !team) fail(409, 'Le direct est terminé : le chat est fermé');
    if (!s.chat_on && !team) fail(409, 'L’organisateur a désactivé le chat');
    const body = cleanText(c.body.body, 200).replace(/\s*\n\s*/g, ' ');
    if (!body) fail(422, 'Écrivez un message');
    if (!team) {
      if (/(https?:\/\/|www\.)/i.test(body)) fail(422, 'Les liens ne sont pas autorisés dans le chat');
      if (await one(`select 1 from organizer_blocks where organizer_id = $1 and user_id = $2`, [ev.organizerId, u.id])) fail(403, 'Vous ne pouvez plus écrire dans ce chat');
      if (s.slow_seconds > 0) {
        const last = await one<{ wait: string }>(`select ceil($3 - extract(epoch from now() - created_at)) as wait from stream_messages where event_id = $1 and user_id = $2 order by id desc limit 1`, [ev.id, u.id, s.slow_seconds]);
        if (last && Number(last.wait) > 0) fail(429, `Mode lent : attendez encore ${Number(last.wait)} s`, 'slow_mode');
      }
    }
    await rateLimit(`live-chat:${u.id}`, 20, 1);
    const r = await one<{ id: string; created_at: Date }>(`insert into stream_messages (event_id, user_id, body, staff) values ($1,$2,$3,$4) returning id, created_at`, [ev.id, u.id, body, team]);
    return { id: Number(r!.id), name: shortName((u.data.name as string) ?? ''), avatarUrl: (u.data.avatarUrl as string) || undefined, body, staff: team, at: r!.created_at.toISOString(), mine: true };
  };

  const unsay: Handler = async (c) => {
    const u = auth(c);
    const ev = await streamEvent(c);
    const mid = str(c.params.mid, 20);
    const m = /^\d{1,18}$/.test(mid) ? await one<{ user_id: string }>(`select user_id from stream_messages where id = $1 and event_id = $2`, [mid, ev.id]) : null;
    if (!m || (m.user_id !== u.id && !canManage(u, ev))) fail(404, 'Message introuvable');
    // L'équipe peut aussi exclure l'auteur du chat : tous ses messages disparaissent et il ne peut plus écrire à l'organisateur
    if (c.query.ban === '1') {
      if (!canManage(u, ev)) fail(403, 'Votre rôle ne permet pas cette action');
      if (m!.user_id === u.id) fail(409, 'Vous ne pouvez pas vous exclure vous-même');
      await db().query(`insert into organizer_blocks (organizer_id, user_id) values ($1,$2) on conflict do nothing`, [ev.organizerId, m!.user_id]);
      await db().query(`update stream_messages set hidden_at = now() where event_id = $1 and user_id = $2 and hidden_at is null`, [ev.id, m!.user_id]);
    } else await db().query(`update stream_messages set hidden_at = now() where id = $1 and hidden_at is null`, [mid]);
    return null;
  };

  const react: Handler = async (c) => {
    const { u, ev } = await access(c);
    const emoji = str(c.body.emoji, 8);
    if (!(REACTIONS as readonly string[]).includes(emoji)) fail(422, 'Réaction invalide');
    if (statusOf(ev, await streamRow(ev.id)) !== 'live') fail(409, 'Les réactions sont ouvertes pendant le direct');
    await rateLimit(`live-react:${u.id}`, 40, 1);
    const r = await one<{ reactions: Record<string, number> }>(
      `insert into event_streams (event_id, reactions) values ($1, jsonb_build_object($2::text, 1))
       on conflict (event_id) do update set reactions = event_streams.reactions || jsonb_build_object($2::text, coalesce((event_streams.reactions->>$2)::int, 0) + 1) returning reactions`, [ev.id, emoji]);
    return { reactions: r!.reactions };
  };

  /** Réglages de l'équipe : démarrer, arrêter, suivre l'horaire, chat, mode lent, message épinglé, rediffusion. */
  const control: Handler = async (c) => {
    const u = auth(c);
    const ev = await streamEvent(c);
    if (!canManage(u, ev)) fail(403, 'Votre rôle ne permet pas cette action');
    const before = await streamRow(ev.id);
    const b = c.body;
    if (b.state !== undefined && !['live', 'ended', 'auto'].includes(String(b.state))) fail(422, 'Action invalide');
    if (b.state === 'live' && ev.status !== 'published') fail(409, 'Publiez l’événement avant de lancer le direct');
    const slow = b.slow === undefined ? before.slow_seconds : Math.floor(Number(b.slow));
    if (!(slow >= 0 && slow <= 300)) fail(422, 'Mode lent : entre 0 et 300 secondes');
    const next = {
      state: b.state === undefined ? before.state : b.state === 'auto' ? null : (b.state as 'live' | 'ended'),
      chat: typeof b.chatOn === 'boolean' ? b.chatOn : before.chat_on,
      replay: typeof b.replay === 'boolean' ? b.replay : before.replay,
      pinned: b.pinned === undefined ? before.pinned : cleanText(b.pinned, 200) || null,
    };
    // « Le direct commence » n'est envoyé qu'au tout premier démarrage, même si l'organisateur coupe puis relance
    const first = await one<{ first: boolean }>(
      `insert into event_streams as es (event_id, state, chat_on, slow_seconds, replay, pinned, started_at, ended_at)
         values ($1,$2,$3,$4,$5,$6, case when $2 = 'live' then now() end, case when $2 = 'ended' then now() end)
       on conflict (event_id) do update set state = excluded.state, chat_on = excluded.chat_on, slow_seconds = excluded.slow_seconds, replay = excluded.replay, pinned = excluded.pinned,
         started_at = coalesce(es.started_at, excluded.started_at), ended_at = coalesce(excluded.ended_at, es.ended_at)
       returning started_at = now() as first`, [ev.id, next.state, next.chat, slow, next.replay, next.pinned]);
    if (first?.first) {
      const ids = ev.tickets.filter((t) => givesOnline(ev, t.id)).map((t) => t.id);
      const people = await all<{ id: string }>(
        `select distinct u.id from tickets t join users u on lower(u.email) = lower(t.owner_email)
          where t.event_id = $1 and t.status in ('valid', 'used') and t.data->>'ticketTypeId' = any($2) and u.status = 'active'`, [ev.id, ids]);
      await notifyUsers(people.map((p) => p.id), { title: 'Le direct commence', body: `${ev.title} : regardez maintenant en ligne.`, url: `/e/${ev.slug}`, channel: 'updates' }).catch((e) => console.error('[direct] notification', e));
    }
    return getStream(c);
  };

  /** Entrée vidéo de l'événement, créée à la première demande. */
  async function ensureInput(ev: EventItem) {
    let id = (await streamRow(ev.id)).input_id;
    // Entrée d'essai terminée ou effacée chez le service : on en prépare une neuve
    if (id && !(await inputUsable(id))) {
      await db().query(`update event_streams set input_id = null where event_id = $1 and input_id = $2`, [ev.id, id]);
      id = null;
    }
    if (!id) {
      const made = await createInput(ev.title.slice(0, 80));
      // Deux membres de l'équipe en même temps : la première entrée enregistrée gagne
      id = (await one<{ input_id: string }>(`insert into event_streams as es (event_id, input_id) values ($1,$2) on conflict (event_id) do update set input_id = coalesce(es.input_id, excluded.input_id) returning input_id`, [ev.id, made]))!.input_id;
    }
    return id!;
  }
  /** Seule l'équipe qui gère un événement en régie peut envoyer de la vidéo. */
  async function broadcaster(c: Ctx) {
    const u = auth(c);
    const ev = await streamEvent(c);
    if (!canManage(u, ev)) fail(403, 'Votre rôle ne permet pas cette action');
    if (!ev.online!.regie) fail(409, 'Cet événement utilise un lien, pas la régie');
    return { u, ev };
  }
  const room = (ev: EventItem) => `direct-${ev.id}`;

  /** Studio navigateur : accès temporaire au salon de la caméra (le salon et les droits sont fixés ici, jamais par le client). */
  const studio: Handler = async (c) => {
    const { u, ev } = await broadcaster(c);
    if (!studioAvailable()) fail(503, 'La diffusion depuis le navigateur n’est pas activée sur la plateforme');
    await rateLimit(`live-studio:${u.id}`, 60, 60);
    return cameraAccess(room(ev), `camera-${u.id}`);
  };
  /** Démarre ou arrête l'envoi de cette caméra vers la régie. */
  const studioRelay: Handler = async (c) => {
    const { u, ev } = await broadcaster(c);
    if (!studioAvailable()) fail(503, 'La diffusion depuis le navigateur n’est pas activée sur la plateforme');
    await rateLimit(`live-relay:${u.id}`, 60, 60);
    try {
      if (c.body.on === true) {
        if (ev.status !== 'published') fail(409, 'Publiez l’événement avant de lancer le direct');
        await startRelay(room(ev), `camera-${u.id}`, (await getInput(await ensureInput(ev))).rtmps, c.body.portrait === true);
      } else await stopRelay(room(ev));
    } catch (e) {
      if (e instanceof Error && 'status' in e && e.status === 409) throw e;
      console.error('[direct] studio', e);
      fail(502, 'Le service vidéo ne répond pas. Réessayez.');
    }
    return null;
  };

  /** Réglages à saisir dans OBS, vMix ou l'encodeur. Réservé à l'équipe qui gère l'événement ; « rotate » change la clé. */
  const ingest: Handler = async (c) => {
    const u = auth(c);
    const ev = await streamEvent(c);
    if (!canManage(u, ev)) fail(403, 'Votre rôle ne permet pas cette action');
    if (!ev.online!.regie) fail(409, 'Cet événement utilise un lien, pas la régie');
    if (!regieAvailable()) fail(503, 'La régie vidéo n’est pas activée sur la plateforme');
    await rateLimit(`live-ingest:${u.id}`, 600, 60);
    try {
      const id = await ensureInput(ev);
      const input = c.method === 'POST' ? await rotateInput(id) : await getInput(id);
      return {
        rtmps: { url: input.rtmps.url, key: input.rtmps.streamKey },
        ...(input.srt ? { srt: { url: input.srt.url, streamId: input.srt.streamId, passphrase: input.srt.passphrase } } : {}),
        signal: await hasSignal(id),
      };
    } catch (e) {
      console.error('[direct] régie', e);
      return fail(502, 'Le service vidéo ne répond pas. Réessayez.');
    }
  };
  /** L'éditeur d'événement propose la saisie sans lien seulement si la régie est activée. */
  const regie: Handler = async (c) => {
    auth(c);
    return { available: regieAvailable() };
  };

  return [
    ['GET', '/events/:id/stream', getStream],
    ['POST', '/events/:id/stream/studio', studio],
    ['POST', '/events/:id/stream/studio/relay', studioRelay],
    ['GET', '/events/:id/stream/ingest', ingest],
    ['POST', '/events/:id/stream/ingest', ingest],
    ['GET', '/stream/regie', regie],
    ['POST', '/events/:id/stream/pulse', pulse],
    ['POST', '/events/:id/stream/leave', leave],
    ['POST', '/events/:id/stream/chat', say],
    ['DELETE', '/events/:id/stream/chat/:mid', unsay],
    ['POST', '/events/:id/stream/react', react],
    ['POST', '/events/:id/stream/control', control],
  ];
}
