import type {
  Ambassador, AppUser, Attendee, AuditEntry, Campaign, Dispute, EventItem, IssuedTicket, Order, Organizer, Payout,
  PlatformTarget, PromoCode, RefundRequest, Report, Review, TeamMember, TeamRole, TicketType, VerificationRequest,
} from '../../src/types.js';
import { all, db, dbPooled, dbRestricted, docs, one, tx, upsert, type Q } from './db.js';
import { hashPassword, passwordNeedsRehash, newAccessKey, newId, newTicketCode, readPurposeToken, sameKey, signPurposeToken, signToken, verifyPassword } from './auth.js';
import { mailConfigured, sendNoticeEmail, sendTicketsEmail, sendVerifyEmail, siteUrl } from './mail.js';
import { createPayment, MIN_HTG, ONLINE_METHODS, payConfigured, verifyPayment, type OnlineMethod, type PayStatus } from './pay.js';
import { analyticsRoutes } from './analytics.js';
import { consumeOtp, normalizePhone, otpConfigured, otpRoutes } from './otp.js';
import { authFlowRoutes, hasGoogleIdentity } from './authflows.js';
import { googleConfigured } from './google.js';
import { createSession, isRecent, logSecurity, notifySecurity, type SessionRow } from './session.js';
import { passkeyLoginOptions, verifyPasskeyLogin } from './webauthn.js';
import { getQuestions, verifyAnswers } from './secrets.js';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { Respond } from './respond.js';
import { securityLog } from './seclog.js';
import { boundedNumber, isProduction, safeWebUrl, unpaidAllowed } from './safety.js';
import { multiEventRoutes } from './multi.js';
import { supportRoutes } from './support.js';
import { marketingRoutes } from './marketing.js';
import { financeRoutes } from './finance.js';
import { boostRoutes, checkBoostPayment, settleBoosts } from './boost.js';
import { notifyFollowers, socialRoutes } from './social.js';
import { ogImageResponse, robotsTxt, seoPageResponse, sitemapResponse } from './seo.js';
import { mediaRoutes, sweepMedia } from './media.js';
import { postRoutes, sweepStories } from './posts.js';
import { LOYAL_GIFT_MAX_HTG } from './loyalty.js';
import { assessOrder, ipHashOf, recordSignal } from './fraud.js';
import { claimReferral, creditBalance, loyaltyEnding, loyaltyOf, referralOf, syncAllReferralCredits } from './loyalty.js';
import { regieAvailable } from './regie.js';
import { doorTypes, givesOnline, NOT_ONLINE_ONLY_SQL, streamRoutes } from './stream.js';
import { communityRoutes, notifyWaitlist, sweepWaitlists } from './community.js';
import { devApiRoutes, fireWebhooks } from './devapi.js';
import { appReleaseRoutes } from './apprelease.js';
import { benefitsFor, checkPremiumPayment, checkSalesBadge, grantVerified, patchRequest, premiumMaintenance, premiumRoutes, tell } from './premium.js';
import { randomBytes } from 'node:crypto';
import { cityCoords, cleanPosition, distanceKm, plainPlace } from './geo.js';
import { DEFAULT_REFUND_DAYS, MAX_REFUND_DAYS, PAYOUT_LAST_DAYS, PAYOUT_MIN_SOLD, payoutState, postponeRefundOpen, refundDaysOf, refundOpen, type PayoutReason } from '../../src/lib/payouts.js';
import { claimOnce, holderEmails, holderUserIds, notifyAllDevices, notifyAudience, notifyEmails, notifyHolders, notifyUsers, organizerUserIds, pushConfigured, type PushMessage } from './push.js';
import { readableBrand } from './color.js';
import { checkFile, DOC_TYPES, safeName, validCover, type FileKind } from './files.js';
import { computeFees, convert, DEFAULT_FEES, DEFAULT_RATES, isDisplayCurrency, RATES, round as roundCur, setRates, USD_TO_HTG, type Currency, type FeeSettings } from './fees.js';
import { activeTier, cleanTiers } from '../../src/lib/pricing.js';

export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}
/** Réponse binaire (fichier) : le routeur ne la convertit pas en JSON. */
export class Binary {
  constructor(public mime: string, public data: Buffer, public cache: string, public name: string) {}
}

const fail = (status: number, message: string, code?: string): never => {
  throw new HttpError(status, message, code);
};

export interface UserRow {
  id: string;
  email: string;
  password_hash: string | null;
  role: AppUser['role'];
  team_role: TeamRole | null;
  team_perms?: string[] | null;
  organizer_id: string | null;
  status: AppUser['status'];
  data: Partial<AppUser>;
  /** Sessions ouvertes avant cette date sont fermées (changement de mot de passe par code WhatsApp). */
  sessions_valid_from?: Date | string | null;
  username?: string | null;
  /** Faux pour les comptes d'avant la refonte : questions de sécurité et conditions restent à enregistrer. */
  auth_complete?: boolean;
}

export interface Ctx {
  user: UserRow | null;
  /** Session serveur (cookie) ; absente pour un ancien jeton ou sans connexion. */
  session?: SessionRow | null;
  cookies?: Record<string, string>;
  userAgent?: string;
  method?: string;
  path?: string;
  authorization?: string;
  geo?: { country?: string; city?: string };
  /** Adresse IP de la connexion (limite de fréquence uniquement). */
  ip?: string;
  params: Record<string, string>;
  query: Record<string, string>;
  body: Record<string, unknown>;
}

type Handler = (c: Ctx) => Promise<unknown>;

// ---------- Utilitaires ----------

export const toAppUser = (u: UserRow): AppUser & { organizerId?: string } => ({
  avatar: '', city: '', joinedAt: '', name: '',
  ...u.data,
  id: u.id,
  email: u.email,
  role: u.role,
  teamRole: u.team_role ?? undefined,
  teamPerms: u.team_perms ?? undefined,
  status: u.status,
  organizerId: u.organizer_id ?? undefined,
  username: u.username ?? undefined,
  authComplete: u.auth_complete !== false,
});

const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v));
const isEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || 'E5';
const slugify = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'evenement';

/** Permissions attribuables à un membre (« équipe » reste réservée à l'administrateur de l'organisation). */
const MEMBER_PERMS = ['dashboard', 'events', 'attendees', 'checkin', 'promos', 'refunds', 'payouts', 'marketing', 'settings'] as const;

const teamPerms: Record<TeamRole, string[]> = {
  admin: ['dashboard', 'events', 'attendees', 'checkin', 'promos', 'refunds', 'payouts', 'marketing', 'team', 'settings'],
  manager: ['dashboard', 'events', 'attendees', 'checkin', 'promos', 'refunds', 'marketing'],
  lead: ['attendees', 'checkin'],
  staff: ['checkin'],
  accountant: ['dashboard', 'attendees', 'refunds', 'payouts'],
};

/** Permissions d'un membre : celles de son rôle, ou la liste personnalisée fixée par l'administrateur de l'organisation. */
function effectivePerms(u: UserRow): string[] {
  const base = teamPerms[u.team_role ?? 'admin'];
  return u.team_perms ? u.team_perms.filter((p) => base.includes(p) || (MEMBER_PERMS as readonly string[]).includes(p)) : base;
}

function auth(c: Ctx): UserRow {
  if (!c.user) fail(401, 'Connectez-vous pour continuer');
  if (c.user!.status === 'suspended') fail(403, 'Compte suspendu');
  return c.user!;
}
function admin(c: Ctx) {
  const u = auth(c);
  if (u.role !== 'admin') fail(403, 'Accès réservé à l’administration');
  return u;
}
/** Organisation sur laquelle agit l'utilisateur, après contrôle de la permission demandée. */
function org(c: Ctx, perm: string): string {
  const u = auth(c);
  if (u.role === 'admin') return c.query.org || u.organizer_id || fail(400, 'Aucune organisation');
  if (u.role !== 'organizer' || !u.organizer_id) fail(403, 'Accès réservé aux organisateurs');
  if (!effectivePerms(u).includes(perm)) fail(403, 'Votre rôle ne permet pas cette action');
  return u.organizer_id!;
}

async function feeSettings(q: Q = db()): Promise<FeeSettings> {
  const r = await one<{ value: Partial<FeeSettings> & { passToBuyer?: boolean } }>(`select value from settings where key = 'fees'`, [], q);
  const { passToBuyer: _legacy, ...stored } = r?.value ?? {};
  // Anciens réglages (« l'acheteur paie tout » ou « l'organisateur paie tout ») : sans part définie, la commission est partagée 50/50
  return { ...DEFAULT_FEES, ...stored };
}
let rateLoadedAt = 0;
let marketTried = 0;
/** Plages acceptées pour un taux venu d'une source externe : une valeur absurde ou un saut brutal est ignoré (jamais crue sur parole). */
export const RATE_MIN = 50;
export const RATE_MAX = 1000;
export const RATE_MAX_JUMP = 0.25;
export const rateAccepted = (next: unknown, current: number) =>
  typeof next === 'number' && Number.isFinite(next) && next >= RATE_MIN && next <= RATE_MAX && Math.abs(next - current) / current <= RATE_MAX_JUMP;

/**
 * Taux du jour (gourdes pour 1 dollar) lu auprès d'une source publique, sans clé ni réglage manuel. Gardé en base avec sa date ;
 * en cas d'échec ou de valeur douteuse, le dernier taux connu reste en vigueur.
 */
export async function updateMarketRate(fetchFn: typeof fetch = fetch): Promise<{ updated: boolean; rate: number; reason?: string }> {
  await refreshRate(true);
  const current = RATES.USD;
  // Taux fixé à la main par l'administration : la mise à jour automatique est suspendue jusqu'au retour en mode automatique
  if (rateMeta.manual) return { updated: false, rate: current, reason: 'taux fixé à la main' };
  try {
    const res = await fetchFn(process.env.RATE_SOURCE_URL || 'https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(6000), redirect: 'error' });
    if (!res.ok) return { updated: false, rate: current, reason: `source ${res.status}` };
    const j = (await res.json()) as { result?: string; rates?: Record<string, unknown> };
    const next = j.rates?.HTG;
    if (j.result !== 'success' || typeof next !== 'number' || !rateAccepted(next, current)) return { updated: false, rate: current, reason: 'valeur refusée' };
    const rate = Math.round(next * 100) / 100;
    await upsert('settings', { key: 'rate', value: { usdToHtg: rate, rates: { USD: rate }, source: 'open.er-api.com', at: new Date().toISOString() } });
    setRates({ USD: rate });
    rateLoadedAt = Date.now();
    return { updated: true, rate };
  } catch (e) {
    console.error('[taux]', (e as Error).message);
    return { updated: false, rate: current, reason: 'source injoignable' };
  }
}

/** Relit le taux enregistré (au plus une fois toutes les 30 s par instance) ; s'il date de plus de 2 jours, une mise à jour est tentée en arrière-plan. */
export const rateMeta: { manual: boolean; source: string; at: string | null } = { manual: false, source: 'défaut', at: null };
export async function refreshRate(force = false) {
  if (!force && Date.now() - rateLoadedAt < 30_000) return;
  const r = await one<{ value: { usdToHtg?: number; rates?: Record<string, number>; at?: string; manual?: boolean; source?: string } }>(`select value from settings where key = 'rate'`);
  setRates({ ...DEFAULT_RATES, ...(r?.value?.usdToHtg ? { USD: r.value.usdToHtg } : {}) });
  rateLoadedAt = Date.now();
  rateMeta.manual = r?.value?.manual === true;
  rateMeta.source = r?.value?.source ?? 'défaut';
  rateMeta.at = r?.value?.at ?? null;
  const age = r?.value?.at ? Date.now() - Date.parse(r.value.at) : Infinity;
  if (!force && !rateMeta.manual && age > 2 * 86_400_000 && Date.now() - marketTried > 3_600_000) {
    marketTried = Date.now();
    void updateMarketRate().catch(() => {});
  }
}
async function audit(c: Ctx, action: string, target: string, q: Q = db()) {
  const e: AuditEntry = { id: newId('al'), at: new Date().toISOString(), actor: (c.user?.data.name as string) ?? 'Admin', action, target };
  await upsert('audit_log', { id: e.id, at: e.at, data: e }, q);
}
/** Journal d'activité de l'organisation (qui a fait quoi) : toujours enregistré, consultable avec l'avantage « équipes avancées ». */
async function act(c: Ctx, orgId: string, action: string, target = '', q: Q = db()) {
  try {
    const u = c.user;
    await q.query(`insert into activity_log (id, organizer_id, user_id, user_name, action, target) values ($1,$2,$3,$4,$5,$6)`,
      [newId('ac'), orgId, u?.id ?? null, (u?.data.name as string) ?? u?.email ?? 'Système', action, target.slice(0, 200)]);
  } catch (e) {
    console.error('[activité]', e);
  }
}
/**
 * Événement tel qu'on peut le montrer à tous : le lien du direct (événement en ligne) est réservé aux détenteurs d'un billet
 * payé, à l'organisation et à l'administration ; il n'est jamais publié dans les listes publiques.
 */
function publicEvent(e: EventItem, u?: UserRow | null): EventItem {
  if (!e.online || u?.role === 'admin' || (u?.organizer_id && u.organizer_id === e.organizerId)) return e;
  return { ...e, online: { platform: e.online.platform, url: '' } };
}
const PAID_ORDER = ['paid', 'partially_refunded'];
/**
 * Événement joint à une commande payée : l'adresse réelle de la vidéo n'est jamais donnée (elle ne sort que par la route du direct).
 * Un billet « en ligne » reçoit à la place l'adresse de la page du direct, que les anciennes versions de l'application savent ouvrir.
 */
function orderEvent(e: EventItem, tickets: IssuedTicket[], u?: UserRow | null): EventItem {
  if (!e.online) return e;
  const ok = tickets.some((t) => ['valid', 'used'].includes(t.status) && givesOnline(e, t.ticketTypeId));
  return { ...publicEvent(e, u), online: { platform: e.online.platform, regie: e.online.regie, url: ok ? `${siteUrl()}/direct/${e.slug}` : '' } };
}

/** Billets d'un type dans une commande. */
const qtyOf = (o: Order, ticketTypeId: string) => o.items.filter((i) => i.ticketTypeId === ticketTypeId).reduce((a, i) => a + i.qty, 0);
/** Commande annulée ou supprimée : ses billets ne comptent plus comme vendus (une commande en attente n'a jamais été comptée). */
const release = (t: TicketType, n: number, status: Order['status']): TicketType =>
  !n || status === 'pending' ? t : { ...t, sold: Math.max(0, t.sold - n) };

async function eventById(id: string, q: Q = db()) {
  return (await docs<EventItem>(`select data from events where id = $1 or slug = $1`, [id], q))[0] ?? null;
}
async function saveEventRow(e: EventItem, q: Q = db()) {
  publicBoot = null; // le catalogue public change (quota, statut…) : la copie en mémoire est périmée
  await upsert('events', { id: e.id, slug: e.slug, organizer_id: e.organizerId, status: e.status, start_at: e.start, data: e }, q);
}
async function orgName(id: string) {
  return (await one<{ name: string }>(`select data->>'name' as name from organizers where id = $1`, [id]))?.name ?? id;
}

/** Billet → ligne de participant (vue organisateur). */
function toAttendee(t: IssuedTicket & { phone?: string; purchasedAt?: string; amount?: number }, ev?: EventItem): Attendee {
  const tt = ev?.tickets.find((x) => x.id === t.ticketTypeId);
  return {
    ...(ev?.venue && tt?.access === 'online' ? { onlineOnly: true } : {}),
    id: t.id, eventId: t.eventId, name: t.holderName, email: t.holderEmail, phone: t.phone ?? '',
    ticketType: tt?.name ?? t.ticketTypeId,
    orderId: t.orderId, checkedIn: t.status === 'used', checkedInAt: t.checkedInAt,
    purchasedAt: t.purchasedAt ?? '', amount: t.amount ?? 0, code: t.code, seat: t.seat, sessionLabel: t.sessionLabel,
  };
}

/** Places vendues par session : { "": ["A-1"], "Jour 1": [...] }. */
async function takenSeats(eventId: string, q: Q = db()) {
  const rows = await all<{ seat: string; session_label: string | null }>(
    `select seat, session_label from tickets where event_id = $1 and seat is not null and status in ('pending','valid','used','resale')`, [eventId], q);
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.session_label ?? ''] ??= []).push(r.seat);
  return out;
}

// ---------- Authentification ----------

async function session(u: UserRow) {
  return { token: signToken(u.id), user: toAppUser(u) };
}

/** Limite de fréquence : refuse (429) au-delà de `max` actions par fenêtre pour une clé donnée, sinon enregistre l'action. */
async function rateLimit(key: string, max: number, windowMinutes: number, q?: Q) {
  const r = await one<{ n: string }>(`select count(*)::text as n from rate_events where key = $1 and at > now() - ($2 || ' minutes')::interval`, [key, String(windowMinutes)], q);
  if (Number(r?.n ?? 0) >= max) fail(429, 'Trop de tentatives. Réessayez plus tard.');
  await (q ?? db()).query(`insert into rate_events (key) values ($1)`, [key]);
  // Ménage : les anciens événements ne servent plus. Une fois sur cent seulement (pas à chaque appel : sous forte charge, chaque
  // requête sensible ferait un balayage de la table) ; l'index sur la date rend la purge rapide.
  if (Math.random() < 0.01) await (q ?? db()).query(`delete from rate_events where at < now() - interval '2 days'`);
}

const COMMON_PASSWORDS = new Set(['12345678', '123456789', '1234567890', 'password', 'password1', 'motdepasse', 'azertyuiop', 'qwertyuiop', 'azerty123', 'qwerty123', 'iloveyou1', 'haiti509509']);

/** Mot de passe acceptable : 8 caractères au moins, une lettre et un chiffre, ni courant ni proche de l'email ou du nom. */
function checkPassword(password: string, email: string, name: string) {
  if (password.length < 8) fail(422, 'Mot de passe trop court (8 caractères au minimum)');
  if (password.length > 200) fail(422, 'Mot de passe trop long');
  if (!/[A-Za-zÀ-ÿ]/.test(password) || !/\d/.test(password)) fail(422, 'Le mot de passe doit contenir au moins une lettre et un chiffre');
  const low = password.toLowerCase();
  if (COMMON_PASSWORDS.has(low) || low === email.split('@')[0] || low === email || low === name.toLowerCase()) fail(422, 'Ce mot de passe est trop courant : choisissez-en un autre');
}

const TERMS_VERSION = '2026-11';

/** Envoie le lien de confirmation d'adresse (sans effet tant que l'envoi d'emails n'est pas configuré). */
async function sendVerification(u: UserRow) {
  if (!mailConfigured()) return false;
  const token = signPurposeToken('verify-email', u.id, 7 * 24 * 3600);
  return sendVerifyEmail(u.email, (u.data.name as string) || u.email, `${siteUrl()}/verifier-email?token=${encodeURIComponent(token)}`);
}

/** Les actions sensibles (publier, se faire verser) exigent une adresse confirmée, dès que l'envoi d'emails est configuré. */
function requireVerified(u: UserRow) {
  if (u.data.emailVerified === false) fail(403, 'Confirmez votre adresse email pour continuer (lien envoyé à votre inscription)');
}

const signup: Handler = async (c) => {
  // Les nouvelles inscriptions passent uniquement par Google dès qu'il est configuré
  if (googleConfigured()) fail(410, 'L’inscription se fait désormais avec Google.', 'use_google');
  const name = str(c.body.name, 80);
  const email = str(c.body.email, 160).toLowerCase();
  const password = typeof c.body.password === 'string' ? c.body.password : '';
  // Champ piège invisible pour les personnes : un robot le remplit
  if (str(c.body.website)) fail(422, 'Inscription refusée');
  if (name.length < 2 || !/\p{L}/u.test(name)) fail(422, 'Indiquez votre nom complet');
  if (!isEmail(email)) fail(422, 'Adresse email invalide');
  checkPassword(password, email, name);
  if (c.body.acceptTerms !== true) fail(422, 'Vous devez accepter les conditions d’utilisation');
  let phone = str(c.body.phone, 30);
  if (phone && !/^\+?[0-9 ().-]{6,20}$/.test(phone)) fail(422, 'Numéro de téléphone invalide');
  // Vérification WhatsApp (dès que le service est configuré) : le numéro doit avoir été confirmé par code, preuve signée du serveur
  let phoneOtpId: string | null = null;
  if (otpConfigured()) {
    const e164 = normalizePhone(phone);
    if (!e164) fail(422, 'Indiquez votre numéro WhatsApp et confirmez-le par code', 'phone_required');
    phoneOtpId = readPurposeToken(typeof c.body.phoneProof === 'string' ? c.body.phoneProof : '', `phone:${e164}`);
    if (!phoneOtpId) fail(422, 'Confirmez votre numéro WhatsApp avec le code reçu', 'phone_unverified');
    if (await one(`select 1 from users where data->>'phone' = $1 and (data->>'phoneVerified')::boolean is true`, [e164])) fail(409, 'Ce numéro est déjà utilisé par un autre compte');
    phone = e164!;
  }
  if (await one(`select 1 from users where email = $1`, [email])) fail(409, 'Un compte existe déjà avec cet email');
  // 5 inscriptions par heure et par connexion
  if (c.ip) await rateLimit(`signup:${c.ip}`, 5, 60);

  return tx(async (q) => {
    const id = newId('u');
    let role: AppUser['role'] = 'participant';
    let teamRole: TeamRole | null = null;
    let organizerId: string | null = null;
    let invitePerms: string[] | null = null;
    // Invitation d'équipe en attente : le compte rejoint l'organisation avec son rôle
    const invite = await one<{ organizer_id: string; data: TeamMember }>(`select organizer_id, data from team_members where lower(email) = $1`, [email], q);
    if (invite) {
      role = 'organizer';
      teamRole = invite.data.role;
      organizerId = invite.organizer_id;
      invitePerms = invite.data.perms ?? null;
      await q.query(`update team_members set data = data || '{"status":"active"}'::jsonb where lower(email) = $1`, [email]);
    }
    // Un seul type de compte à l'inscription : la personne devient organisatrice plus tard (POST /auth/organizer)
    const data = {
      name, avatar: initials(name), city: '', joinedAt: new Date().toISOString().slice(0, 10),
      ...(phone ? { phone } : {}),
      ...(phoneOtpId ? { phoneVerified: true } : {}),
      // Preuve de l'acceptation (version et date) ; adresse à confirmer dès que l'envoi d'emails est configuré
      terms: { version: TERMS_VERSION, at: new Date().toISOString() },
      ...(mailConfigured() ? { emailVerified: false } : {}),
    };
    await q.query(
      `insert into users (id, email, password_hash, role, team_role, organizer_id, data, team_perms) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
      [id, email, await hashPassword(password), role, teamRole, organizerId, JSON.stringify(data), invitePerms ? JSON.stringify(invitePerms) : null],
    );
    // La preuve du numéro ne sert qu'une fois
    if (phoneOtpId && !(await consumeOtp(phoneOtpId, 'register', q))) fail(422, 'Confirmez votre numéro WhatsApp avec le code reçu', 'phone_unverified');
    const u = (await one<UserRow>(`select * from users where id = $1`, [id], q))!;
    return u;
  }).then(async (u) => {
    // Hors transaction : un échec d'envoi ne doit pas annuler l'inscription
    await sendVerification(u).catch(() => false);
    return session(u);
  });
};

/** Lien reçu par email : confirme l'adresse. */
const verifyEmail: Handler = async (c) => {
  const id = readPurposeToken(str(c.body.token, 1000), 'verify-email');
  if (!id) fail(400, 'Lien invalide ou expiré');
  const u = await one<UserRow>(`select * from users where id = $1`, [id]);
  if (!u) fail(400, 'Lien invalide ou expiré');
  await db().query(`update users set data = data || '{"emailVerified":true}'::jsonb where id = $1`, [id]);
  return { ok: true };
};

/** Renvoie le lien de confirmation (3 par heure). */
const resendVerification: Handler = async (c) => {
  const u = auth(c);
  if (u.data.emailVerified !== false) return { sent: false };
  await rateLimit(`verify:${u.id}`, 3, 60);
  return { sent: await sendVerification(u) };
};

/** Empreinte factice : sert à dépenser le même temps de calcul pour un compte inconnu. */
const DUMMY_HASH = ['scrypt2', '65536', '8', '2', Buffer.alloc(16, 7).toString('base64'), Buffer.alloc(64, 9).toString('base64')].join('$');

const login: Handler = async (c) => {
  const email = str(c.body.email, 160).toLowerCase();
  const password = typeof c.body.password === 'string' ? c.body.password : '';
  // Anti force brute : 20 essais par 15 minutes et par connexion, et 10 échecs par heure et par compte
  if (c.ip) await rateLimit(`login:${c.ip}`, 20, 15);
  const failedKey = `loginfail:${email.slice(0, 160)}`;
  if (Number((await one<{ n: string }>(`select count(*)::text as n from rate_events where key = $1 and at > now() - interval '1 hour'`, [failedKey]))?.n ?? 0) >= 10)
    fail(429, 'Trop de tentatives. Réessayez plus tard.', 'rate_limited');
  const u = await one<UserRow>(`select * from users where email = $1`, [email]);
  // Même message dans tous les cas : on ne révèle pas si le compte existe. Un compte associé à Google ne se connecte plus par mot de passe.
  const hasGoogle = u ? !!(await one(`select 1 from auth_identities where user_id = $1 and provider = 'google' and status = 'active'`, [u.id])) : false;
  // Même durée de calcul que le compte existe ou non (pas d'énumération par chronométrage)
  const okPassword = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH);
  // Ancien coût de hachage : on calcule aussi le nouveau hachage (servi à la migration si le mot de passe est bon, perdu sinon)
  // pour que la durée reste la même que pour un compte inconnu ou déjà migré
  const rehashed = u && passwordNeedsRehash(u.password_hash) ? await hashPassword(password) : null;
  if (!u || hasGoogle || !okPassword) {
    await db().query(`insert into rate_events (key) values ($1)`, [failedKey]);
    securityLog('login_failed', { ip: c.ip, known: !!u });
    fail(401, 'Email ou mot de passe incorrect');
  }
  if (u!.status === 'suspended') fail(403, 'Ce compte est suspendu. Contactez le support.');
  // Ancien coût de hachage : le mot de passe vient d'être prouvé, on le re-hache avec le coût actuel (migration transparente)
  if (rehashed) await db().query(`update users set password_hash = $2 where id = $1`, [u!.id, rehashed]).catch(() => {});
  // Session serveur (cookie HttpOnly) : aucun jeton n'est renvoyé au navigateur
  const s = await createSession(u!.id, { method: 'password', userAgent: c.userAgent, ip: c.ip });
  return Respond.json({ user: toAppUser(u!) }, [s.cookie]);
};

const me: Handler = async (c) => {
  const u = auth(c);
  return { ...toAppUser(u), hasGoogle: await hasGoogleIdentity(u.id) };
};

const updateMe: Handler = async (c) => {
  const u = auth(c);
  const patch: Record<string, string> = {};
  for (const k of ['name', 'phone', 'city'] as const) if (typeof c.body[k] === 'string') patch[k] = str(c.body[k], 120);
  // Alertes « nouvel événement près de chez moi » : activées par défaut, désactivables
  const flags: Record<string, boolean> = {};
  if (typeof c.body.notifyNearby === 'boolean') flags.notifyNearby = c.body.notifyNearby;
  // Un numéro confirmé par code ne se change pas ici (sinon la vérification serait contournée)
  if (u.data.phoneVerified === true) delete patch.phone;
  if (patch.name) patch.avatar = initials(patch.name);
  // Photo de profil : « » la retire (le fichier est supprimé) ; sinon l'adresse doit être une photo de CE compte
  if (c.body.avatarUrl === '') {
    await db().query(`delete from files where user_id = $1 and kind = 'avatar'`, [u.id]);
    await db().query(`update users set data = data - 'avatarUrl' where id = $1`, [u.id]);
  } else if (typeof c.body.avatarUrl === 'string' && c.body.avatarUrl !== u.data.avatarUrl) {
    const m = /^\/api\/files\/([\w-]{6,40})$/.exec(c.body.avatarUrl);
    const own = m && (await one(`select 1 from files where id = $1 and user_id = $2 and kind = 'avatar'`, [m[1], u.id]));
    if (!own) fail(422, 'Photo de profil invalide');
    patch.avatarUrl = c.body.avatarUrl;
  }
  await db().query(`update users set data = data || $2::jsonb where id = $1`, [u.id, JSON.stringify({ ...patch, ...flags })]);
  if (flags.notifyNearby === false) await db().query(`update device_tokens set lat = null, lng = null, located_at = null where user_id = $1`, [u.id]);
  return toAppUser((await one<UserRow>(`select * from users where id = $1`, [u.id]))!);
};

/** Un participant ouvre son espace organisateur : une organisation est créée à son nom. */
const becomeOrganizer: Handler = async (c) => {
  const u = auth(c);
  if (u.organizer_id) return toAppUser(u);
  const orgName = str(c.body.orgName, 80) || '';
  const country = str(c.body.country, 10).toUpperCase();
  if (orgName.length < 2) fail(422, 'Indiquez le nom de votre organisation.', 'org_name_required');
  if (!/^[A-Z]{2}$/.test(country)) fail(422, 'Choisissez le pays de votre organisation.', 'org_country_required');
  await rateLimit(`becomeorg:${u.id}`, 5, 60);
  return tx(async (q) => {
    await createOrganization(u, orgName, country, q);
    return toAppUser((await one<UserRow>(`select * from users where id = $1`, [u.id], q))!);
  });
};

/** Crée l'organisation d'un compte, qui en devient l'administrateur d'équipe. Renvoie son identifiant. */
async function createOrganization(u: UserRow, name: string, country: string, q: Q): Promise<string> {
  const id = newId('org');
  let slug = slugify(name);
  if (await one(`select 1 from organizers where slug = $1`, [slug], q)) slug = `${slug}-${id.slice(-4).toLowerCase()}`;
  const o: Organizer = { id, slug, name, verified: false, avatar: initials(name), followers: 0, eventsCount: 0, city: (u.data.city as string) ?? '', country, kind: 'individual' };
  await upsert('organizers', { id, slug, data: o }, q);
  const mid = newId('m');
  await upsert('team_members', { id: mid, organizer_id: id, email: u.email, data: { id: mid, name: (u.data.name as string) || u.email, email: u.email, role: 'admin', status: 'active' } satisfies TeamMember }, q);
  const role = u.role === 'admin' ? 'admin' : 'organizer';
  await q.query(`update users set role = $2, team_role = 'admin', organizer_id = $3 where id = $1`, [u.id, role, id]);
  return id;
}

/**
 * L'administration nomme n'importe quel compte « organisateur vérifié », pour 1 an ou à vie, sans demande ni paiement.
 * L'organisation est créée si le compte n'en a pas.
 */
const adminNameOrganizer: Handler = async (c) => {
  admin(c);
  if (c.body.duration !== 'year' && c.body.duration !== 'lifetime') fail(422, 'Choisissez la durée : 1 an ou à vie');
  const lifetime = c.body.duration === 'lifetime';
  const u = await one<UserRow>(`select * from users where id = $1`, [c.params.id]);
  if (!u) fail(404, 'Utilisateur introuvable');
  if (u!.status === 'suspended') fail(409, 'Ce compte est suspendu : réactivez-le d’abord');
  if (u!.organizer_id && u!.team_role && u!.team_role !== 'admin') fail(409, 'Ce compte est membre de l’équipe d’un autre organisateur : nommez plutôt le propriétaire');
  const orgName = str(c.body.orgName, 80);
  if (!u!.organizer_id && orgName.length < 2) fail(422, 'Indiquez le nom de votre organisation.', 'org_name_required');
  const actor = (c.user?.data.name as string) ?? c.user?.email ?? 'Admin';
  const { orgId, name } = await tx(async (q) => {
    let orgId = u!.organizer_id;
    if (!orgId) orgId = await createOrganization(u!, orgName, String((u!.data as { country?: string }).country ?? '') || 'HT', q);
    else {
      if (u!.role === 'participant') await q.query(`update users set role = 'organizer', team_role = 'admin' where id = $1`, [u!.id]);
      if (!lifetime) {
        const sub = await one<{ plan: string; status: string }>(`select plan, status from premium_subscriptions where organizer_id = $1`, [orgId], q);
        if (sub?.plan === 'lifetime' && sub.status === 'active') fail(409, 'Cet organisateur a payé le forfait à vie : il ne peut pas être ramené à 1 an');
        // Passage de « à vie » à « 1 an » : la durée repart d'aujourd'hui
        const was = await one<{ l: string | null }>(`select data->>'lifetimeVerified' as l from organizers where id = $1`, [orgId], q);
        if (was?.l === 'true') {
          await q.query(`update organizers set data = data - 'lifetimeVerified' where id = $1`, [orgId]);
          await q.query(`update premium_subscriptions set expires_at = now() where organizer_id = $1`, [orgId]);
        }
      }
    }
    return { orgId, name: await grantVerified(orgId, actor, '', q, lifetime) };
  });
  clearPublicBootstrap();
  await audit(c, lifetime ? 'Organisateur nommé à vie' : 'Organisateur nommé pour 1 an', `${name} (${u!.email})`);
  await tell(orgId, 'Organisateur vérifié', lifetime ? 'L’administration vous a nommé organisateur vérifié à vie.' : 'L’administration vous a nommé organisateur vérifié pour 1 an.');
  return { organizerId: orgId };
};

const changePassword: Handler = async (c) => {
  const u = auth(c);
  // Numéro WhatsApp vérifié et service actif : le changement passe obligatoirement par un code (pas de contournement par cette route)
  if (otpConfigured() && u.data.phoneVerified === true) fail(403, 'Pour votre sécurité, le changement de mot de passe se fait avec un code WhatsApp.', 'otp_required');
  const next = typeof c.body.next === 'string' ? c.body.next : '';
  await rateLimit(`chgpw:${u.id}`, 10, 60);
  if (!(await verifyPassword(String(c.body.current ?? ''), u.password_hash))) fail(422, 'Mot de passe actuel incorrect');
  if (next.length < 8) fail(422, 'Mot de passe trop court');
  await db().query(`update users set password_hash = $2 where id = $1`, [u.id, await hashPassword(next)]);
  return null;
};

const deleteMe: Handler = async (c) => {
  const u = auth(c);
  if (u.role === 'admin') fail(409, 'Un administrateur ne peut pas supprimer son compte ici');
  // Opération irréversible : l'identité doit avoir été confirmée il y a moins de 10 minutes (session par cookie)
  if (c.session && !isRecent(c.session)) fail(403, 'Confirmez votre identité pour supprimer votre compte.', 'reauth_required');
  await db().query(`delete from files where user_id = $1 and kind in ('avatar', 'event_photo')`, [u.id]);
  await db().query(`delete from users where id = $1`, [u.id]);
  return null;
};

// ---------- Public ----------

/** Catalogue public (visiteur sans compte) gardé en mémoire quelques secondes : des milliers de visiteurs ne font qu'une lecture de la base. */
let publicBoot: { at: number; value?: unknown; pending?: Promise<unknown> } | null = null;
const bootCacheMs = () => (process.env.BOOTSTRAP_CACHE_MS !== undefined ? Number(process.env.BOOTSTRAP_CACHE_MS) : process.env.VITEST ? 0 : 5000);
export const clearPublicBootstrap = () => { publicBoot = null; };

const bootstrap: Handler = async (c) => {
  const ttl = bootCacheMs();
  if (c.user || !(ttl > 0)) return bootstrapFor(c);
  if (publicBoot?.value && Date.now() - publicBoot.at < ttl) return publicBoot.value;
  if (publicBoot?.pending) return publicBoot.pending; // une lecture déjà en cours : on l'attend au lieu d'en lancer une autre
  const pending = bootstrapFor(c).then((value) => { publicBoot = { at: Date.now(), value }; return value; }, (e) => { publicBoot = null; throw e; });
  publicBoot = { at: publicBoot?.at ?? 0, value: publicBoot?.value, pending };
  return pending;
};

const bootstrapFor: Handler = async (c) => {
  const u = c.user;
  const events = await docs<EventItem>(
    // Les événements privés ne sont jamais dans le catalogue public : seulement pour leur organisation, l'administration et les personnes
    // qui y ont un billet (commande ou billet transféré), pour que leurs billets et commandes restent lisibles
    `select data from events where (status = 'published' and coalesce(data->>'private', 'false') <> 'true') or organizer_id = $1 or $2
       or id in (select event_id from orders where user_id = $3) or id in (select event_id from tickets where lower(owner_email) = $4)
     order by start_at`,
    [u?.organizer_id ?? '', u?.role === 'admin', u?.id ?? '', (u?.email ?? '').toLowerCase()],
  );
  const organizers = await docs<Organizer>(`select data from organizers order by data->>'name'`);
  // Abonnés réels (table follows) ; le nombre enregistré dans la fiche ne sert que d'ancien repli
  const counts = new Map((await all<{ organizer_id: string; n: string }>(`select organizer_id, count(*) as n from follows group by organizer_id`)).map((r) => [r.organizer_id, Number(r.n)]));
  for (const o of organizers) o.followers = counts.get(o.id) ?? 0;
  return {
    events: events.map((e) => publicEvent(e, u)), organizers,
    fees: await feeSettings(),
    rate: USD_TO_HTG,
    rates: { ...RATES },
    site: await siteInfo(),
  };
};

const getEvent: Handler = async (c) => {
  const e = await eventById(c.params.id);
  const u = c.user;
  const mine = u?.role === 'admin' || (!!u?.organizer_id && u.organizer_id === e?.organizerId);
  if (!e || (e.status !== 'published' && e.status !== 'ended' && !mine)) fail(404, 'Événement introuvable');
  // Événement privé : l'adresse secrète est la seule clé. L'identifiant interne ne suffit pas (sauf pour son organisation,
  // l'administration et les personnes qui ont déjà un billet), pour qu'on ne puisse pas le deviner ou l'énumérer.
  if (e!.private === true && !mine && c.params.id !== e!.slug && !(await holdsTicketFor(u, e!.id))) fail(404, 'Événement introuvable');
  return { ...publicEvent(e!, u), taken: await takenSeats(e!.id) };
};

/** Événement que la personne a le droit de voir (publié ou terminé ; brouillon pour son équipe ; privé seulement par son adresse secrète, son équipe, l'administration ou un détenteur de billet) ; 404 sinon. */
async function visibleEvent(c: Ctx, idOrSlug: string): Promise<EventItem> {
  const e = await eventById(idOrSlug);
  const u = c.user;
  const mine = u?.role === 'admin' || (!!u?.organizer_id && u.organizer_id === e?.organizerId);
  if (!e || (e.status !== 'published' && e.status !== 'ended' && !mine)) fail(404, 'Événement introuvable');
  if (e!.private === true && !mine && idOrSlug !== e!.slug && !(await holdsTicketFor(u, e!.id))) fail(404, 'Événement introuvable');
  return e!;
}

/** Événement terminé : sa fin (heure locale d'Haïti) est passée. */
function eventEnded(ev: EventItem) {
  const nowLocal = new Date().toLocaleString('sv-SE', { timeZone: 'America/Port-au-Prince' }).replace(' ', 'T');
  return localMs(ev.end) < Date.parse(`${nowLocal}Z`);
}

/** Date de première publication (fil d'actualité) : posée une seule fois, jamais à chaque enregistrement. */
async function stampPublished(id: string) {
  await db().query(`update events set published_at = now() where id = $1 and status = 'published' and published_at is null`, [id]);
}

/** La personne connectée a-t-elle une commande ou un billet pour cet événement ? */
async function holdsTicketFor(u: UserRow | null, eventId: string) {
  if (!u) return false;
  return !!(await one(
    `select 1 from orders where event_id = $1 and user_id = $2 union all select 1 from tickets where event_id = $1 and lower(owner_email) = $3 limit 1`,
    [eventId, u.id, (u.email ?? '').toLowerCase()],
  ));
}

/** Lien d'un parrainage (?ref=CODE) : seul le prénom de l'ambassadeur est montré, jamais la liste ni les commissions. */
const referral: Handler = async (c) => {
  if (c.ip) await rateLimit(`ref:${c.ip}`, 60, 60);
  const r = await one<{ name: string; code: string }>(`select data->>'name' as name, code from ambassadors where code = upper($1)`, [str(c.params.code, 40)]);
  if (!r) fail(404, 'Code inconnu');
  return { code: r!.code, name: (r!.name ?? '').split(' ')[0] };
};

const validatePromo: Handler = async (c) => {
  // Énumération de codes promo : 60 essais par heure et par connexion
  if (c.ip) await rateLimit(`promo:${c.ip}`, 60, 60);
  const p = (await docs<PromoCode>(`select data from promo_codes where upper(code) = upper($1)`, [str(c.body.code, 40)]))[0];
  const eventId = str(c.body.eventId, 60);
  if (!p || !p.active || p.used >= p.limit || new Date(p.expiresAt) < new Date()) return null;
  if (p.eventId !== 'all' && p.eventId !== eventId) return null;
  if (p.eventId === 'all') {
    // Un code « tous les événements » ne vaut que pour l'organisateur qui l'a créé
    const owner = await one<{ organizer_id: string }>(`select organizer_id from promo_codes where id = $1`, [p.id]);
    const ev = await eventById(eventId);
    if (!ev || ev.organizerId !== owner?.organizer_id) return null;
  }
  return p;
};

const reportEvent: Handler = async (c) => {
  if (c.ip) await rateLimit(`report:${c.ip}`, 10, 60);
  const reasons: Report['reason'][] = ['misleading', 'scam', 'inappropriate', 'cancelled', 'other'];
  const reason = str(c.body.reason, 20) as Report['reason'];
  if (!reasons.includes(reason)) fail(422, 'Motif invalide');
  const r: Report = {
    id: newId('rp'), eventId: str(c.body.eventId, 60), reason, details: str(c.body.details, 1000),
    reporter: (c.user?.data.name as string) ?? 'Visiteur', status: 'open', createdAt: new Date().toISOString(),
  };
  if (!(await eventById(r.eventId))) fail(404, 'Événement introuvable');
  await upsert('reports', { id: r.id, event_id: r.eventId, status: r.status, created_at: r.createdAt, data: r });
  return null;
};

// ---------- Commandes ----------

/**
 * État initial d'une commande, décidé par le serveur (jamais par le navigateur) :
 *  - rien à payer → payée ; virement → en attente de réception des fonds ; paiement en ligne → en attente de la passerelle ;
 *  - tout autre cas (moyen non pris en charge, passerelle absente) : refusé en production, accepté seulement en démonstration/développement.
 */
function orderStatus(method: Order['method'], subtotal: number, total: number): 'paid' | 'pending' {
  if (total <= 0 && subtotal <= 0) return 'paid';
  if (method === 'transfer') return 'pending';
  if (ONLINE_METHODS.includes(method)) {
    if (payConfigured()) return total > 0 ? 'pending' : 'paid';
    if (unpaidAllowed()) return 'paid';
    fail(503, 'Le paiement en ligne est momentanément indisponible. Réessayez plus tard.', 'payment_unavailable');
  }
  if (total <= 0) return 'paid';
  if (unpaidAllowed()) return 'paid';
  return fail(422, 'Ce moyen de paiement n’est pas disponible.', 'payment_method_unavailable');
}

const createOrder: Handler = async (c) => {
  // Un compte (acheteur ou organisateur) est obligatoire pour acheter : les billets sont rattachés au compte
  const me = auth(c);
  // Limite de débit : 30 commandes par heure et par connexion (retenue de stock, abus)
  if (c.ip) await rateLimit(`order:${c.ip}`, 30, 60);
  const b = c.body as {
    eventId: string; items: { ticketTypeId: string; qty: number; seats?: string[] }[]; promoCode?: string; useCredit?: boolean;
    method: Order['method']; currency: Currency; buyer: { name: string; email: string; phone?: string };
    sessionLabel?: string; referral?: string; lang?: string; src?: string; marketingOptIn?: boolean;
  };
  const methods: Order['method'][] = ['card', 'moncash', 'natcash', 'kashpaw', 'paypal', 'transfer'];
  if (!methods.includes(b.method)) fail(422, 'Moyen de paiement invalide');
  if (!isDisplayCurrency(b.currency)) fail(422, 'Devise invalide');
  // Titulaire : celui indiqué, sinon le compte qui achète
  const buyer = { name: str(b.buyer?.name, 80) || str(me.data.name, 80), email: (str(b.buyer?.email, 160) || me.email).toLowerCase(), phone: str(b.buyer?.phone, 30) || undefined };
  if (!buyer.name || !isEmail(buyer.email)) fail(422, 'Nom et email de l’acheteur requis');
  if (!Array.isArray(b.items) || !b.items.length) fail(422, 'Panier vide');

  const accessKey = newAccessKey();
  const lang = b.lang === 'en' || b.lang === 'es' ? b.lang : 'fr';
  try {
    const result = await tx(async (q) => {
      // Verrou sur l'événement : deux achats simultanés ne peuvent pas dépasser le quota
      const row = await one<{ data: EventItem }>(`select data from events where id = $1 for update`, [b.eventId], q);
      const ev = row?.data;
      if (!ev || ev.status !== 'published') fail(404, 'Cet événement n’est pas en vente');
      const now = new Date();
      let count = 0;
      const lines = b.items.map((it) => {
        const tt = ev!.tickets.find((t) => t.id === it.ticketTypeId);
        const qty = Math.floor(num(it.qty));
        if (!tt || !(qty > 0)) fail(422, 'Billet invalide');
        if (qty > tt!.maxPerOrder) fail(422, `Maximum ${tt!.maxPerOrder} billets « ${tt!.name} » par commande`);
        if (tt!.sold + qty > tt!.quota) fail(409, `Plus assez de billets « ${tt!.name} »`);
        if (new Date(tt!.salesEnd) < now) fail(409, `La vente des billets « ${tt!.name} » est terminée`);
        const seats = ev!.seated && tt!.access !== 'online' ? (it.seats ?? []).map((s) => str(s, 10)) : undefined;
        if (seats && seats.length !== qty * (tt!.groupSize ?? 1)) fail(422, 'Choisissez toutes vos places');
        // Tarif dégressif : le prix est celui du palier en vigueur à cet instant (calculé ici, jamais envoyé par l'écran)
        const a = activeTier(tt!, now.getTime());
        if (a.tier && a.left !== undefined && qty > a.left) fail(409, `Il ne reste que ${a.left} billet(s) « ${tt!.name} » à ce prix : réduisez la quantité`);
        count += qty;
        // `tt` porte le prix en vigueur (calculs de la commande) ; `orig` est le billet de l'événement, dont on augmente le compteur de ventes
        return { tt: a.tier ? { ...tt!, price: a.price } : tt!, orig: tt!, qty, seats };
      });
      if (count > ev!.maxPerPerson) fail(422, `Maximum ${ev!.maxPerPerson} billets par personne`);

      const srcCode = b.src ? ((await one<{ code: string }>(`select code from tracking_links where code = $1 and organizer_id = $2 and (event_id is null or event_id = $3)`, [str(b.src, 20), ev!.organizerId, ev!.id], q))?.code ?? '') : '';
      // Les prix sont fixés en gourdes : toute devise autre que le dollar est un affichage, la commande est comptée en
      // gourdes (la plateforme de paiement prélève de toute façon des gourdes) et garde la devise choisie à titre indicatif
      const display = b.currency;
      const cur: Currency = display === 'USD' ? 'USD' : 'HTG';
      const c2 = (v: number) => Math.round(convert(v, ev!.currency, cur) * 100) / 100;
      const subtotal = c2(lines.reduce((a, l) => a + l.qty * l.tt.price, 0));
      let promo: PromoCode | undefined;
      let discount = 0;
      if (b.promoCode) {
        promo = (await docs<PromoCode>(`select data from promo_codes where upper(code) = upper($1) for update`, [str(b.promoCode, 40)], q))[0];
        if (!promo || !promo.active || promo.used >= promo.limit || new Date(promo.expiresAt) < now || (promo.eventId !== 'all' && promo.eventId !== ev!.id))
          fail(409, 'Ce code promo n’est plus valable');
        if (promo!.startsAt && new Date(promo!.startsAt) > now) fail(409, 'Ce code promo n’est pas encore valable');
        // Options avancées : seuls les billets visés comptent, et le minimum de billets s'apprécie sur eux
        const eligible = promo!.ticketTypeId ? lines.filter((l) => l.tt.id === promo!.ticketTypeId) : lines;
        const eligibleQty = eligible.reduce((a, l) => a + l.qty, 0);
        if (promo!.ticketTypeId && eligibleQty === 0) fail(409, 'Ce code promo ne s’applique pas aux billets choisis');
        if (promo!.minQty && eligibleQty < promo!.minQty) fail(409, `Ce code promo demande au moins ${promo!.minQty} billet(s)`);
        if (promo!.perEmailLimit) {
          const used = Number((await one<{ n: string }>(
            `select count(*) as n from orders where lower(buyer_email) = lower($1) and data->>'promoCode' = $2 and status in ('paid', 'pending', 'partially_refunded')`, [buyer.email, promo!.code], q))?.n ?? 0);
          if (used >= promo!.perEmailLimit) fail(409, 'Vous avez déjà utilisé ce code promo le nombre de fois autorisé');
        }
        await q.query(`update promo_codes set data = jsonb_set(data, '{used}', to_jsonb((data->>'used')::int + 1)) where id = $1`, [promo!.id]);
        const eligibleSubtotal = c2(eligible.reduce((a, l) => a + l.qty * l.tt.price, 0));
        discount = Math.min(eligibleSubtotal, promo!.type === 'percent' ? Math.round(eligibleSubtotal * promo!.value) / 100 : c2(promo!.value));
      }
      const paidTickets = lines.filter((l) => l.tt.price > 0).reduce((a, l) => a + l.qty, 0);
      const fb = computeFees(await feeSettings(q), subtotal - discount, paidTickets, cur);

      // Crédit de parrainage (payé par EVENT509) : réduit ce qu'il reste à payer ; l'organisateur est crédité comme pour une vente
      let payTotal = fb.total;
      let creditHTG = 0;
      if (b.useCredit === true && me && fb.total > 0) {
        await q.query(`select pg_advisory_xact_lock(hashtext($1))`, [`credit:${me.id}`]);
        const balance = await creditBalance(me.id, q);
        const wantHTG = Math.round(cur === 'USD' ? fb.total * USD_TO_HTG : fb.total);
        creditHTG = Math.min(balance, wantHTG);
        if (creditHTG > 0) payTotal = Math.max(0, roundCur(fb.total - (cur === 'USD' ? creditHTG / USD_TO_HTG : creditHTG), cur));
        // Le crédit ne couvre pas les arrondis : si presque tout est couvert, le reste est offert aussi
        if (payTotal > 0 && payTotal < 1 && cur === 'HTG') payTotal = 0;
      }
      const order: Order = {
        id: newId('o'), eventId: ev!.id, createdAt: now.toISOString(),
        items: lines.map((l) => ({ ticketTypeId: l.tt.id, qty: l.qty, unitPrice: l.tt.price, seats: l.seats })),
        subtotal, discount, fees: fb.fee, total: payTotal, currency: cur,
        ...(creditHTG > 0 ? { creditUsed: creditHTG } : {}),
        ...(display !== cur ? { displayCurrency: display, displayTotal: roundCur(convert(payTotal, cur, display), display) } : {}),
        // Le virement attend la réception des fonds ; les autres moyens seront confirmés par la passerelle de paiement
        method: subtotal === 0 ? 'card' : b.method,
        // Une commande n'est « payée » que si rien n'est à payer, ou (démonstration et développement seulement) sans passerelle.
        // Virement et paiement en ligne (MonCash, NatCash, KashPaw, carte) : en attente jusqu'à la confirmation du paiement.
        status: orderStatus(b.method, subtotal, payTotal),
        buyerName: buyer.name, buyerEmail: buyer.email, buyerPhone: buyer.phone,
        promoCode: promo?.code, referral: str(b.referral, 40) || undefined, sessionLabel: str(b.sessionLabel, 80) || undefined,
        // Lien de suivi : gardé seulement s'il existe et appartient à l'organisateur de l'événement
        src: srcCode || undefined, marketingOptIn: b.marketingOptIn === true ? true : undefined,
      };
      if (creditHTG > 0) await q.query(`insert into credit_uses (id, user_id, order_id, amount_htg) values ($1,$2,$3,$4)`, [newId('cu'), me!.id, order.id, creditHTG]);
      // Détection de fraude à la carte : un risque élevé est refusé, un risque moyen passe et l'administration est prévenue
      if (!(process.env.FRAUD_DISABLED === '1' && process.env.VERCEL_ENV !== 'production') && me && order.total > 0 && (ONLINE_METHODS as readonly string[]).includes(b.method)) {
        const ipHash = ipHashOf(c.ip);
        const amountHTG = order.currency === 'USD' ? order.total * USD_TO_HTG : order.total;
        const risk = await assessOrder({ userId: me.id, ipHash, email: buyer.email, amountHTG, qty: count });
        const blocked = risk.level === 'high';
        await recordSignal({ orderId: blocked ? null : order.id, userId: me.id, ipHash, email: buyer.email, amountHTG, risk, blocked }).catch((e) => console.error('[fraud]', e));
        if (blocked) fail(403, 'Paiement refusé par mesure de sécurité. Réessayez dans quelques minutes ou contactez le support si vous pensez à une erreur.', 'fraud_blocked');
      }
      await q.query(`insert into orders (id, event_id, user_id, buyer_email, status, created_at, data, access_key) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [order.id, order.eventId, c.user?.id ?? null, buyer.email, order.status, order.createdAt, JSON.stringify(order), accessKey]);

      const tickets: IssuedTicket[] = [];
      const rows: unknown[][] = [];
      for (const l of lines) {
        // Pas de réservation : un billet ne compte comme vendu qu'une fois payé
        if (order.status !== 'pending') l.orig.sold += l.qty;
        const unit = l.tt.price ? c2(l.tt.price) : 0;
        for (let i = 0; i < l.qty; i++) {
          const t: IssuedTicket & { phone?: string; purchasedAt: string; amount: number } = {
            id: newId('it'), code: newTicketCode(), eventId: ev!.id, ticketTypeId: l.tt.id, holderName: buyer.name, holderEmail: buyer.email,
            // Tant que le virement n'est pas confirmé, le billet existe (il réserve sa place) mais ne passe pas à l'entrée
            seat: l.seats?.[i], status: order.status === 'pending' ? 'pending' : 'valid', orderId: order.id, sessionLabel: order.sessionLabel,
            phone: buyer.phone, purchasedAt: order.createdAt, amount: unit,
          };
          tickets.push(t);
          rows.push([t.id, t.code, t.eventId, t.orderId, t.holderEmail, t.seat ?? null, t.sessionLabel ?? null, t.status, JSON.stringify(t)]);
        }
      }
      // Une seule requête pour tous les billets (au lieu d'une par billet, sous le verrou de l'événement)
      if (rows.length)
        await q.query(
          `insert into tickets (id, code, event_id, order_id, owner_email, seat, session_label, status, data)
           select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::jsonb[])`,
          [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => rows.map((r) => r[i])),
        );
      await saveEventRow(ev!, q);
      if (order.referral)
        await q.query(
          `update ambassadors set data = jsonb_set(jsonb_set(data, '{sales}', to_jsonb((data->>'sales')::numeric + $2)), '{revenue}', to_jsonb((data->>'revenue')::numeric + $3)) where code = $1 and organizer_id = $4`,
          [order.referral, tickets.length, subtotal, ev!.organizerId],
        );
      return { order, tickets, event: ev! };
    });
    if (c.user) await safely(() => db().query(`delete from waitlist where event_id = $1 and user_id = $2 and ticket_type_id = any($3)`, [result.event.id, c.user!.id, result.order.items.map((i) => i.ticketTypeId)]));
    // Paiement en ligne : la plateforme renvoie l'adresse de sa page sécurisée (MonCash, NatCash, KashPaw ou carte)
    let payUrl: string | undefined;
    if (result.order.status === 'pending' && payConfigured() && ONLINE_METHODS.includes(result.order.method)) {
      try {
        const amountHtg = Math.round(convert(result.order.total, result.order.currency, 'HTG'));
        if (amountHtg < MIN_HTG) fail(422, `Le montant minimum pour un paiement en ligne est de ${MIN_HTG} HTG`);
        const p = await createPayment({ reference: result.order.id, amountHtg, method: result.order.method as OnlineMethod });
        payUrl = p.url;
        await db().query(`update orders set data = data || $2::jsonb where id = $1`, [result.order.id, JSON.stringify({ payTx: p.transactionId })]);
      } catch (e) {
        // La commande n'est pas payable : on libère les places tout de suite
        await dropOrder(result.order.id);
        if (e instanceof HttpError) throw e;
        console.error('[pay]', e);
        fail(502, 'Le paiement en ligne est momentanément indisponible. Réessayez dans un instant.');
      }
    }
    // Billets par email (pas de compte nécessaire) : un échec d'envoi n'annule jamais la commande
    const emailSent = result.order.status === 'paid'
      ? await sendTicketsEmail({ to: buyer.email, name: buyer.name, lang, event: result.event, tickets: result.tickets, orderId: result.order.id, accessKey })
      : false;
    if (result.order.status === 'paid') {
      await notifySale(result.order, result.event, result.tickets.length, accessKey);
      await emitSale(result.order, result.event, result.tickets.length);
    }
    return { order: result.order, tickets: result.tickets, accessKey, emailSent, ...(payUrl ? { payUrl } : {}) };
  } catch (e) {
    // Index unique sur les places : quelqu'un vient de prendre la même place
    if ((e as { code?: string }).code === '23505') fail(409, 'Une des places choisies vient d’être vendue. Choisissez-en une autre.');
    throw e;
  }
};


// ---------- Notifications push ----------
// Elles ne bloquent jamais l'action qui les déclenche : une erreur est seulement journalisée.

const eventPath = (e: EventItem) => `/e/${e.slug}`;
const orderPath = (orderId: string, key: string) => `/commande/${orderId}?k=${encodeURIComponent(key)}`;

async function safely(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    console.error('[push]', e);
  }
}

/** Achat : billet pour l'acheteur (si son appareil est connu), puis nouvelle vente et « presque complet » pour l'organisation. */
async function notifySale(order: Order, ev: EventItem, count: number, key: string) {
  if (!pushConfigured()) return;
  await safely(async () => {
    await notifyEmails([order.buyerEmail], { title: 'Billet reçu', body: `${count} billet(s) pour ${ev.title}`, url: orderPath(order.id, key), channel: 'tickets' });
  });
  await notifyTeamSale(ev, count);
}

/** Webhook « ticket.sold » : aucune donnée personnelle d'acheteur, seulement l'identifiant de commande et les montants. */
async function emitSale(order: Order, ev: EventItem, count: number) {
  await fireWebhooks(ev.organizerId, 'ticket.sold', {
    orderId: order.id, eventId: ev.id, eventTitle: ev.title, tickets: count, amount: order.subtotal - order.discount, currency: order.currency, createdAt: order.createdAt,
  });
}

/** Nouvelle vente et « presque complet » pour l'organisation. */
async function notifyTeamSale(ev: EventItem, count: number) {
  // Règle des 500 billets vendus : badge offert pour 1 an (contrôle léger, jamais bloquant pour la vente)
  await safely(() => checkSalesBadge(ev.organizerId));
  if (!pushConfigured()) return;
  await safely(async () => {
    const team = await organizerUserIds(ev.organizerId);
    await notifyUsers(team, { title: 'Nouvelle vente', body: `${count} billet(s) vendu(s) — ${ev.title}`, url: '/organisateur/participants', channel: 'sales' });
    const capacity = ev.tickets.reduce((s, x) => s + x.quota, 0);
    const sold = ev.tickets.reduce((s, x) => s + x.sold, 0);
    if (capacity > 0 && sold / capacity >= 0.9 && (await claimOnce(`almost-full:${ev.id}`)))
      await notifyUsers(team, { title: 'Presque complet', body: `${ev.title} : ${sold}/${capacity} billets vendus`, url: `/organisateur/evenements/${ev.id}/stats`, channel: 'sales' });
  });
}

/** Acheteur (email, compte) et organisation d'une commande, pour les notifications. */
async function orderParties(orderId: string) {
  return one<{ email: string | null; user_id: string | null; organizer_id: string | null; title: string | null }>(
    `select lower(o.data->>'buyerEmail') as email, o.user_id, e.organizer_id, e.data->>'title' as title
     from orders o left join events e on e.id = o.event_id where o.id = $1`, [orderId]);
}

/** Prévient l'acheteur d'une commande (compte et email d'achat, un seul envoi par appareil). Jamais bloquant. */
async function tellBuyer(orderId: string, m: PushMessage) {
  if (!pushConfigured()) return;
  await safely(async () => {
    const p = await orderParties(orderId);
    if (p) await notifyAudience({ userIds: [p.user_id], emails: [p.email] }, m);
  });
}

/** Prévient l'équipe d'une organisation. Jamais bloquant. */
async function tellOrg(orgId: string | null | undefined, m: PushMessage) {
  if (!pushConfigured() || !orgId) return;
  await safely(async () => { await notifyUsers(await organizerUserIds(orgId), m); });
}

/** Prévient les administrateurs. Jamais bloquant. */
async function tellAdmins(m: PushMessage) {
  if (!pushConfigured()) return;
  await safely(async () => { await notifyUsers((await adminAccounts()).map((a) => a.id), m); });
}

/** Modification importante ou annulation : tous les détenteurs de billets valables sont prévenus. */

/**
 * Nouvel événement publié : les personnes de la même ville (ville et pays de leur profil, au moins un téléphone enregistré)
 * et celles dont le téléphone se trouve à moins de 40 km (position GPS partagée, moins de 30 jours) sont prévenues. Une seule fois par événement, au plus une alerte de proximité par personne et par jour, jamais l'équipe
 * de l'organisation, et seulement pour un lieu physique pas encore terminé. Désactivable (réglage « notifyNearby »).
 */
/** Rayon des alertes de proximité autour de la ville de l'événement (position du téléphone). */
const NEARBY_KM = 40;

async function notifyNearby(ev: EventItem) {
  if (ev.private === true || !pushConfigured() || !ev.venue?.city || localMs(ev.end) < Date.now()) return;
  await safely(async () => {
    const city = plainPlace(ev.venue!.city);
    if (!city || !(await claimOnce(`nearby:${ev.id}`))) return;
    const country = (ev.venue!.country || 'HT').toUpperCase();
    const team = new Set(await organizerUserIds(ev.organizerId));
    const rows = await all<{ id: string; city: string | null }>(
      `select distinct u.id, u.data->>'city' as city from users u join device_tokens d on d.user_id = u.id
       where u.status = 'active' and upper(coalesce(u.data->>'country', 'HT')) = $1
         and coalesce(u.data->>'notifyNearby', 'true') <> 'false' and u.data->>'city' is not null limit 5000`, [country]);
    const day = new Date().toISOString().slice(0, 10);
    const wanted = new Set<string>();
    for (const r of rows) if (!team.has(r.id) && plainPlace(r.city) === city) wanted.add(r.id);
    // Position du téléphone (GPS) : à moins de NEARBY_KM de la ville de l'événement, positions de moins de 30 jours
    const here = cityCoords(ev.venue!.city, ev.venue!.country);
    if (here) {
      const gps = await all<{ id: string; lat: number; lng: number }>(
        `select distinct u.id, d.lat, d.lng from users u join device_tokens d on d.user_id = u.id
         where u.status = 'active' and coalesce(u.data->>'notifyNearby', 'true') <> 'false' and d.lat is not null and d.lng is not null
           and d.located_at > now() - interval '30 days' and d.lat between $1 and $2 and d.lng between $3 and $4 limit 5000`,
        [here.lat - 0.5, here.lat + 0.5, here.lng - 0.7, here.lng + 0.7]);
      for (const g of gps) if (!team.has(g.id) && distanceKm({ lat: g.lat, lng: g.lng }, here) <= NEARBY_KM) wanted.add(g.id);
    }
    const ids: string[] = [];
    for (const id of wanted) if (await claimOnce(`nearby-user:${id}:${day}`)) ids.push(id);
    for (let i = 0; i < ids.length; i += 100)
      await notifyUsers(ids.slice(i, i + 100), { title: 'Nouvel événement près de chez vous', body: `${ev.title} · ${ev.venue!.city}`, url: eventPath(ev), channel: 'updates' });
  });
}

async function notifyEventChange(before: EventItem | undefined, after: EventItem) {
  if (!pushConfigured()) return;
  if (after.status === 'published' && before?.status !== 'published') {
    await notifyNearby(after);
    await safely(async () => notifyFollowers(after, await orgName(after.organizerId)));
  }
  if (!before) return;
  await safely(async () => {
    if (after.status === 'cancelled' && before.status !== 'cancelled') {
      await notifyHolders(after.id, { title: 'Événement annulé', body: `${after.title} a été annulé`, url: eventPath(after), channel: 'tickets' });
    } else if (after.status === 'published' && (before.start !== after.start || JSON.stringify(before.venue) !== JSON.stringify(after.venue))) {
      await notifyHolders(after.id, { title: 'Événement modifié', body: `${after.title} : date ou lieu mis à jour`, url: eventPath(after), channel: 'tickets' });
    }
  });
}


/** Comptes administrateurs actifs (notifiés des suppressions). */
async function adminAccounts() {
  return all<{ id: string; email: string }>(`select id, email from users where role = 'admin' and status = 'active'`);
}

/**
 * Suppression de commande ou d'événement par un administrateur : l'acheteur (ou les détenteurs) et les
 * administrateurs sont prévenus par notification push et par email. Jamais bloquant.
 */
async function notifyDeletion(opts: { title: string; body: string; adminBody: string; emails: string[]; userIds: string[]; url: string }) {
  await safely(async () => {
    const msg = { url: opts.url, channel: 'tickets' as const };
    await notifyEmails(opts.emails, { ...msg, title: opts.title, body: opts.body });
    await notifyUsers(opts.userIds, { ...msg, title: opts.title, body: opts.body });
    const admins = await adminAccounts();
    await notifyUsers(admins.map((a) => a.id), { url: '/admin/transactions', channel: 'sales', title: opts.title, body: opts.adminBody });
    for (const to of [...new Set(opts.emails)].slice(0, 200)) await sendNoticeEmail(to, opts.title, opts.title, [opts.body]);
    for (const a of admins) await sendNoticeEmail(a.email, opts.title, opts.title, [opts.adminBody]);
  });
}

/** Retrouver une commande et ses billets : par le lien reçu (clé d'accès) ou, une fois connecté, par son compte. */
async function orderAccess(c: Ctx, id: string, key: string, q: Q = db()) {
  const r = await one<{ user_id: string | null; access_key: string | null; data: Order }>(`select user_id, access_key, data from orders where id = $1`, [id], q);
  const mine = !!c.user && r?.user_id === c.user.id;
  // Même réponse (introuvable) si la commande n'existe pas ou si la clé est fausse
  if (!r || !(mine || sameKey(r.access_key, key))) fail(404, 'Commande introuvable');
  return r!;
}

const getOrder: Handler = async (c) => {
  const r = await orderAccess(c, c.params.id, str(c.query.k, 60));
  const tickets = await docs<IssuedTicket>(`select data from tickets where order_id = $1 order by id`, [c.params.id]);
  const ev = await eventById(r.data.eventId);
  return { order: r.data, tickets, event: ev && (PAID_ORDER.includes(r.data.status) ? orderEvent(ev, tickets, c.user) : publicEvent(ev, c.user)), claimed: !!r.user_id };
};

/** Rattacher une commande passée sans compte au compte connecté : la clé du lien prouve que la commande est bien la sienne. */
const claimOrder: Handler = async (c) => {
  const u = auth(c);
  const r = await orderAccess(c, c.params.id, str(c.body.key, 60));
  if (r.user_id && r.user_id !== u.id) fail(409, 'Cette commande est déjà rattachée à un autre compte');
  await db().query(`update orders set user_id = $2 where id = $1`, [c.params.id, u.id]);
  return null;
};

// Un billet appartient à un compte seulement si sa commande y est rattachée (achat connecté, ou lien de commande réclamé).
// Une adresse email seule ne suffit jamais : elle n'est pas vérifiée à l'inscription.
const myTickets: Handler = async (c) => {
  const u = auth(c);
  return docs<IssuedTicket>(
    `select t.data from tickets t join orders o on o.id = t.order_id
     where o.user_id = $1 and o.status <> 'pending' and t.status <> 'pending' order by t.data->>'purchasedAt' desc nulls last`, [u.id]);
};
const myOrders: Handler = async (c) => {
  const u = auth(c);
  // Une commande non payée n'apparaît nulle part : elle n'existe qu'au paiement confirmé
  return docs<Order>(`select data from orders where user_id = $1 and status <> 'pending' order by created_at desc`, [u.id]);
};

async function ownTicket(c: Ctx, id: string, q: Q = db()) {
  const u = auth(c);
  const t = (await docs<IssuedTicket>(
    `select t.data from tickets t join orders o on o.id = t.order_id where t.id = $1 and o.user_id = $2`,
    [id, u.id], q))[0];
  if (!t) fail(404, 'Billet introuvable');
  return t!;
}

/** Délai de remboursement par défaut des événements (réglage de l'administrateur « jours avant l'événement », 7 sinon). */
async function defaultRefundDays() {
  const n = Number((await siteInfo()).organizerRefundDays);
  return Number.isInteger(n) && n >= 0 && n <= MAX_REFUND_DAYS ? n : DEFAULT_REFUND_DAYS;
}

const requestRefund: Handler = async (c) => {
  const u = auth(c);
  const o = (await docs<Order>(`select data from orders where id = $1 and user_id = $2`, [c.params.id, u.id]))[0];
  if (!o) fail(404, 'Commande introuvable');
  if (o!.status !== 'paid') fail(409, 'Cette commande ne peut pas être remboursée');
  // Une seule demande à la fois par commande (contrôle aussi côté base, verrou sur la commande)
  if (o!.refundRequest || (await one(`select 1 from refunds where order_id = $1 and status = 'pending'`, [o!.id]))) fail(409, 'Une demande de remboursement existe déjà pour cette commande.');
  await rateLimit(`refund:${u.id}`, 10, 60);
  const ev = await eventById(o!.eventId);
  // Délai de remboursement de l'événement : passé ce délai, plus de demande (sauf événement annulé)
  if (ev && ev.status !== 'cancelled') {
    const days = refundDaysOf(ev, await defaultRefundDays());
    const postponeDays = Number((await siteInfo()).postponeDays) || 7;
    if (!refundOpen(ev, Date.now(), await defaultRefundDays()) && !postponeRefundOpen(ev, Date.now(), postponeDays))
      fail(409, days === 0 ? 'Cet événement n’accepte pas de remboursement (sauf annulation ou erreur de facturation).' : `La période de remboursement de cet événement est terminée (jusqu’à ${days} jour(s) avant l’événement).`, 'refund_closed');
  }
  const reason = str(c.body.reason, 500);
  const r: RefundRequest = {
    id: newId('r'), orderId: o!.id, buyer: o!.buyerName, eventTitle: ev?.title ?? '', amount: o!.total, currency: o!.currency,
    reason, createdAt: new Date().toISOString(), status: 'pending',
  };
  const refundRequest = { reason, at: r.createdAt, status: 'pending' as const };
  await tx(async (q) => {
    // Verrou sur la commande : deux demandes simultanées ne créent qu'un remboursement
    const fresh = await one<{ data: Order }>(`select data from orders where id = $1 and user_id = $2 for update`, [o!.id, u.id], q);
    if (!fresh || fresh.data.status !== 'paid' || fresh.data.refundRequest) fail(409, 'Une demande de remboursement existe déjà pour cette commande.');
    await upsert('refunds', { id: r.id, organizer_id: ev?.organizerId ?? null, order_id: o!.id, status: r.status, created_at: r.createdAt, data: r }, q);
    await q.query(`update orders set data = data || $2::jsonb where id = $1`, [o!.id, JSON.stringify({ refundRequest })]);
  });
  await tellOrg(ev?.organizerId, { title: 'Demande de remboursement', body: `${o!.buyerName} · ${ev?.title ?? ''}`.trim(), url: '/organisateur/remboursements', channel: 'sales' });
  return refundRequest;
};

/**
 * Transfert d'un billet valable vers une adresse email : l'ancien billet est désactivé (sa place libérée) et le destinataire reçoit
 * une commande gratuite à lui, avec sa propre clé d'accès et un NOUVEAU code QR. `userId` rattache la commande à un compte (invitation acceptée).
 */
async function moveTicket(q: Q, t: IssuedTicket, to: string, userId: string | null) {
  if (t.status !== 'valid') fail(409, 'Ce billet ne peut plus être transféré');
  const ev = (await eventById(t.eventId, q))!;
  const key = newAccessKey();
  const order: Order = {
    id: newId('o'), eventId: t.eventId, createdAt: new Date().toISOString(),
    items: [{ ticketTypeId: t.ticketTypeId, qty: 1, unitPrice: 0, seats: t.seat ? [t.seat] : undefined }],
    subtotal: 0, discount: 0, fees: 0, total: 0, currency: ev.currency, method: 'card', status: 'paid',
    buyerName: to, buyerEmail: to, sessionLabel: t.sessionLabel,
  };
  await q.query(`insert into orders (id, event_id, user_id, buyer_email, status, created_at, data, access_key) values ($1,$2,$3,$4,'paid',$5,$6,$7)`,
    [order.id, order.eventId, userId, to, order.createdAt, JSON.stringify(order), key]);
  // L'ancien billet est désactivé et sa place libérée avant d'émettre le nouveau
  await q.query(`update tickets set status = 'transferred', seat = null, data = data || $2::jsonb where id = $1`, [t.id, JSON.stringify({ status: 'transferred', transferredTo: to })]);
  const fresh: IssuedTicket = { ...t, id: newId('it'), code: newTicketCode(), holderName: to, holderEmail: to, status: 'valid', orderId: order.id, transferredTo: undefined };
  await q.query(
    `insert into tickets (id, code, event_id, order_id, owner_email, seat, session_label, status, data) values ($1,$2,$3,$4,$5,$6,$7,'valid',$8)`,
    [fresh.id, fresh.code, fresh.eventId, fresh.orderId, to, fresh.seat ?? null, fresh.sessionLabel ?? null, JSON.stringify(fresh)],
  );
  return { ticketId: t.id, to, newCode: fresh.code, link: `/commande/${order.id}?k=${key}`, ev, fresh, order, key };
}

/**
 * Billet offert du badge Fidèle : un par période de 3 mois, pour l'événement de son choix (billet jusqu'à 2 500 HTG, sans place numérotée).
 * L'administration EVENT509 paie : la place compte comme vendue au prix normal, donc l'organisateur est crédité comme pour une vente.
 */
const claimLoyaltyGift: Handler = async (c) => {
  const u = auth(c);
  if (u.status !== 'active') fail(403, 'Compte inactif');
  await rateLimit(`gift:${u.id}`, 10, 60);
  const l = await loyaltyOf(u.id);
  if (!l.active) fail(409, 'Le badge Fidèle n’est pas actif', 'loyalty_inactive');
  if (!l.gift.available) fail(409, l.gift.nextAt ? `Votre billet offert est déjà utilisé : le prochain sera disponible le ${l.gift.nextAt.slice(0, 10)}` : 'Billet offert indisponible', 'gift_used');
  const eventId = str(c.body.eventId, 80);
  const ttId = str(c.body.ticketTypeId, 60);
  const out = await tx(async (q) => {
    // Un seul billet offert par période, même si deux demandes arrivent en même temps : verrou par personne puis revérification
    await q.query(`select pg_advisory_xact_lock(hashtext($1))`, [`gift:${u.id}`]);
    if (await one(`select 1 from loyalty_gifts where user_id = $1 and created_at > now() - interval '3 months'`, [u.id], q)) fail(409, 'Votre billet offert est déjà utilisé', 'gift_used');
    const row = await one<{ data: EventItem }>(`select data from events where id = $1 for update`, [eventId], q);
    const ev = row?.data;
    if (!ev || ev.status !== 'published') fail(404, 'Cet événement n’est pas en vente');
    const tt = ev!.tickets.find((t) => t.id === ttId);
    if (!tt) fail(422, 'Billet invalide');
    if (ev!.seated) fail(409, 'Ce billet demande de choisir une place : choisissez un événement sans place numérotée');
    const now = new Date();
    if (new Date(tt!.salesEnd) < now || new Date(tt!.salesStart) > now) fail(409, 'La vente de ce billet n’est pas ouverte');
    if (tt!.sold + 1 > tt!.quota) fail(409, 'Plus de billet disponible');
    const a = activeTier(tt!, now.getTime());
    if (a.tier && a.left !== undefined && a.left < 1) fail(409, 'Plus de billet à ce prix');
    const price = a.tier ? a.price : tt!.price;
    const htg = Math.round(convert(price, ev!.currency, 'HTG'));
    if (htg > LOYAL_GIFT_MAX_HTG) fail(409, `Le billet offert est limité à ${LOYAL_GIFT_MAX_HTG} HTG : choisissez un billet moins cher`, 'gift_cap');
    if (await one(`select 1 from tickets t join orders o on o.id = t.order_id where o.user_id = $1 and t.event_id = $2 and t.status in ('valid','used','resale')`, [u.id, ev!.id], q)) fail(409, 'Vous avez déjà un billet pour cet événement');
    const key = newAccessKey();
    const order: Order = {
      id: newId('o'), eventId: ev!.id, createdAt: now.toISOString(), items: [{ ticketTypeId: tt!.id, qty: 1, unitPrice: 0 }],
      subtotal: 0, discount: 0, fees: 0, total: 0, currency: ev!.currency === 'USD' ? 'USD' : 'HTG', method: 'card', status: 'paid',
      buyerName: (u.data.name as string) || u.email, buyerEmail: u.email,
    };
    await q.query(`insert into orders (id, event_id, user_id, buyer_email, status, created_at, data, access_key) values ($1,$2,$3,$4,'paid',$5,$6,$7)`,
      [order.id, order.eventId, u.id, u.email, order.createdAt, JSON.stringify({ ...order, loyaltyGift: true, giftValueHTG: htg }), key]);
    const t: IssuedTicket = { id: newId('it'), code: newTicketCode(), eventId: ev!.id, ticketTypeId: tt!.id, holderName: order.buyerName, holderEmail: u.email, status: 'valid', orderId: order.id };
    await q.query(`insert into tickets (id, code, event_id, order_id, owner_email, seat, session_label, status, data) values ($1,$2,$3,$4,$5,null,null,'valid',$6)`, [t.id, t.code, t.eventId, t.orderId, u.email, JSON.stringify(t)]);
    // La place compte comme vendue : l'organisateur est payé au prix normal (par l'administration), les quotas restent justes
    tt!.sold += 1;
    await saveEventRow(ev!, q);
    await q.query(`insert into loyalty_gifts (id, user_id, order_id, event_id, amount_htg) values ($1,$2,$3,$4,$5)`, [newId('lg'), u.id, order.id, ev!.id, htg]);
    return { ev: ev!, order, ticket: t, key };
  });
  await safely(() => notifyUsers([u.id], { title: 'Votre billet offert est prêt', body: out.ev.title, url: '/billets', channel: 'tickets' }));
  return { orderId: out.order.id, ticketId: out.ticket.id, link: `/commande/${out.order.id}?k=${out.key}` };
};

const transferTicket: Handler = async (c) => {
  const to = str(c.body.to, 160).toLowerCase();
  if (!isEmail(to)) fail(422, 'Indiquez l’adresse email du destinataire');
  const lang = c.body.lang === 'en' || c.body.lang === 'es' ? c.body.lang : 'fr';
  const out = await tx(async (q) => moveTicket(q, await ownTicket(c, c.params.id, q), to, null));
  const emailSent = await sendTicketsEmail({ to, name: to, lang, event: out.ev, tickets: [out.fresh], orderId: out.order.id, accessKey: out.key });
  await safely(() => notifyEmails([to], { title: 'Billet reçu', body: `On vous a transféré un billet pour ${out.ev.title}`, url: orderPath(out.order.id, out.key), channel: 'tickets' }));
  return { ticketId: out.ticketId, to, newCode: out.newCode, link: out.link, emailSent };
};

// ---------- Invitations par billets groupés : un lien par billet, offert à un ami ----------
const INVITE_DAYS = 7;
/** Crée (ou renouvelle) le lien d'invitation d'un billet ; l'ami le reçoit, se connecte et récupère son propre billet (nouveau QR). */
const inviteTicket: Handler = async (c) => {
  const u = auth(c);
  await rateLimit(`invite:${u.id}`, 60, 60);
  const t = await ownTicket(c, c.params.id);
  if (t.status !== 'valid') fail(409, 'Ce billet ne peut plus être offert');
  const ev = await eventById(t.eventId);
  if (!ev) fail(404, 'Événement introuvable');
  const token = randomBytes(18).toString('hex');
  await tx(async (q) => {
    // Un seul lien actif par billet : l'ancien cesse de fonctionner
    await q.query(`delete from ticket_invites where ticket_id = $1 and used_at is null`, [t.id]);
    await q.query(`insert into ticket_invites (token, ticket_id, inviter_id, expires_at) values ($1,$2,$3, now() + make_interval(days => $4))`, [token, t.id, u.id, INVITE_DAYS]);
  });
  return { token, url: `/e/${ev!.slug}?invite=${token}`, expiresInDays: INVITE_DAYS };
};
/** Aperçu public d'une invitation : qui invite, à quel événement ; rien d'autre. */
const peekInvite: Handler = async (c) => {
  const token = str(c.params.token, 80);
  const r = await one<{ ticket_id: string; inviter_id: string; expired: boolean; used: boolean }>(
    `select ticket_id, inviter_id, expires_at < now() as expired, used_at is not null as used from ticket_invites where token = $1`, [token]);
  if (!r) return { valid: false };
  const t = (await docs<IssuedTicket>(`select data from tickets where id = $1`, [r.ticket_id]))[0];
  if (!t || t.status !== 'valid' || r.expired || r.used) return { valid: false, reason: r.used ? 'used' : r.expired ? 'expired' : 'gone' };
  const ev = await eventById(t.eventId);
  if (!ev) return { valid: false };
  const inviter = await one<{ name: string | null }>(`select data->>'name' as name from users where id = $1`, [r.inviter_id]);
  const tt = ev.tickets.find((x) => x.id === t.ticketTypeId);
  return { valid: true, inviter: shortName(inviter?.name ?? ''), ticketName: tt?.name ?? 'Billet', event: { id: ev.id, slug: ev.slug, title: ev.title, start: ev.start } };
};
/** Accepter une invitation (compte requis) : le billet passe à la personne, avec un nouveau code QR ; l'ancien ne fonctionne plus. */
const acceptInvite: Handler = async (c) => {
  const u = auth(c);
  if (u.status !== 'active') fail(403, 'Compte inactif');
  await rateLimit(`invite-accept:${u.id}`, 30, 60);
  const token = str(c.params.token, 80);
  const out = await tx(async (q) => {
    const r = await one<{ ticket_id: string; inviter_id: string }>(
      `select ticket_id, inviter_id from ticket_invites where token = $1 and used_at is null and expires_at > now() for update`, [token], q);
    if (!r) fail(404, 'Cette invitation n’est plus valable');
    if (r!.inviter_id === u.id) fail(409, 'C’est votre propre invitation : envoyez le lien à un ami');
    const t = (await docs<IssuedTicket>(`select data from tickets where id = $1 for update`, [r!.ticket_id], q))[0];
    if (!t || t.status !== 'valid') fail(409, 'Ce billet n’est plus disponible');
    const moved = await moveTicket(q, t!, (u.email ?? '').toLowerCase(), u.id);
    await q.query(`update ticket_invites set used_at = now(), used_by = $2 where token = $1`, [token, u.id]);
    return { ...moved, inviterId: r!.inviter_id };
  });
  await safely(() => notifyUsers([out.inviterId], { title: 'Invitation acceptée', body: `${shortName((u.data.name as string) ?? '')} a récupéré son billet pour ${out.ev.title}`, url: '/billets', channel: 'tickets' }));
  return { ticketId: out.fresh.id, code: out.newCode, eventSlug: out.ev.slug, orderLink: out.link };
};

const listResale: Handler = async (c) =>
  docs<IssuedTicket>(`select data from resale_listings where $1 = '' or event_id = $1 order by price`, [c.query.eventId ?? '']);

const createResale: Handler = async (c) => {
  const price = boundedNumber(c.body.price, 1, 10_000_000);
  if (price === null) return fail(422, 'Prix invalide');
  return tx(async (q) => {
    const t = await ownTicket(c, c.params.id, q);
    if (t.status !== 'valid') fail(409, 'Ce billet ne peut pas être revendu');
    // Un événement privé n'a pas de revente : une annonce le ferait apparaître sur la page publique de revente
    if ((await eventById(t.eventId, q))?.private === true) fail(409, 'Les billets d’un événement privé ne peuvent pas être revendus.', 'private_no_resale');
    const listing: IssuedTicket = { ...t, id: newId('rs'), status: 'resale', resalePrice: price };
    await q.query(`update tickets set status = 'resale', data = data || '{"status":"resale"}'::jsonb where id = $1`, [t.id]);
    await upsert('resale_listings', { id: listing.id, ticket_id: t.id, event_id: t.eventId, price, data: listing }, q);
    return null;
  });
};

const cancelResale: Handler = async (c) => {
  const u = auth(c);
  await tx(async (q) => {
    const l = await one<{ ticket_id: string }>(
      `select r.ticket_id from resale_listings r join tickets t on t.id = r.ticket_id join orders o on o.id = t.order_id where t.code = $1 and o.user_id = $2`, [c.params.code, u.id], q);
    if (!l) fail(404, 'Annonce introuvable');
    await q.query(`delete from resale_listings where ticket_id = $1`, [l!.ticket_id]);
    await q.query(`update tickets set status = 'valid', data = data || '{"status":"valid"}'::jsonb where id = $1`, [l!.ticket_id]);
  });
  return null;
};

const buyResale: Handler = async (c) => {
  const u = auth(c);
  // La revente n'est reliée à aucune passerelle de paiement : acheter ici créerait une commande « payée » sans encaisser un centime
  // (et sans rien verser au vendeur). En production, l'achat est donc fermé tant qu'un paiement vérifié n'est pas branché.
  if (isProduction()) fail(503, 'L’achat de billets en revente n’est pas encore disponible.', 'resale_unavailable');
  await rateLimit(`resale:${u.id}`, 20, 60);
  const buyer = { name: str(c.body.name, 80) || (u.data.name as string), email: (str(c.body.email, 160) || u.email).toLowerCase() };
  return tx(async (q) => {
    const l = await one<{ ticket_id: string; price: string; data: IssuedTicket }>(`select ticket_id, price, data from resale_listings where id = $1 for update`, [c.params.id], q);
    if (!l) fail(410, 'Ce billet vient d’être vendu');
    const old = (await docs<IssuedTicket>(`select data from tickets where id = $1`, [l!.ticket_id], q))[0]!;
    // On ne s'achète pas son propre billet
    if (await one(`select 1 from tickets t join orders o on o.id = t.order_id where t.id = $1 and o.user_id = $2`, [old.id, u.id], q)) fail(409, 'C’est votre propre billet.');
    const ev = (await eventById(old.eventId, q))!;
    const order: Order = {
      id: newId('o'), eventId: old.eventId, createdAt: new Date().toISOString(),
      items: [{ ticketTypeId: old.ticketTypeId, qty: 1, unitPrice: Number(l!.price), seats: old.seat ? [old.seat] : undefined }],
      subtotal: Number(l!.price), discount: 0, fees: 0, total: Number(l!.price), currency: ev.currency, method: 'card', status: 'paid',
      buyerName: buyer.name, buyerEmail: buyer.email, sessionLabel: old.sessionLabel,
    };
    await q.query(`insert into orders (id, event_id, user_id, buyer_email, status, created_at, data) values ($1,$2,$3,$4,'paid',$5,$6)`,
      [order.id, order.eventId, u.id, buyer.email, order.createdAt, JSON.stringify(order)]);
    await q.query(`delete from resale_listings where id = $1`, [c.params.id]);
    // L'ancien code est annulé et sa place libérée avant d'émettre le nouveau billet
    await q.query(`update tickets set status = 'transferred', seat = null, data = data || '{"status":"transferred"}'::jsonb where id = $1`, [old.id]);
    const t: IssuedTicket = { ...old, id: newId('it'), code: newTicketCode(), holderName: buyer.name, holderEmail: buyer.email, status: 'valid', resalePrice: undefined, orderId: order.id };
    await q.query(
      `insert into tickets (id, code, event_id, order_id, owner_email, seat, session_label, status, data) values ($1,$2,$3,$4,$5,$6,$7,'valid',$8)`,
      [t.id, t.code, t.eventId, t.orderId, t.holderEmail, t.seat ?? null, t.sessionLabel ?? null, JSON.stringify(t)],
    );
    return t;
  });
};

// ---------- Organisateur ----------

const orgEvents: Handler = async (c) => docs<EventItem>(`select data from events where organizer_id = $1 order by start_at desc`, [org(c, 'events')]);

const saveEvent: Handler = async (c) => {
  const orgId = org(c, 'events');
  requireVerified(c.user!);
  const e = c.body as unknown as EventItem;
  if (!str(e.title) || !Array.isArray(e.tickets)) fail(422, 'Événement incomplet');
  // Contrôle strict des valeurs reçues : rien n'est cru parce que le formulaire l'a envoyé
  if (e.tickets.length < 1 || e.tickets.length > 40) fail(422, 'Un événement a entre 1 et 40 types de billets');
  if (str(e.title, 300).length > 150) fail(422, 'Titre trop long (150 caractères au maximum)');
  if (typeof e.description === 'string' && e.description.length > 10_000) fail(422, 'Description trop longue');
  if (e.currency !== undefined && e.currency !== 'HTG' && e.currency !== 'USD') fail(422, 'Devise invalide');
  if (e.maxPerPerson !== undefined && boundedNumber(e.maxPerPerson, 1, 500, true) === null) fail(422, 'Nombre maximum de billets par personne invalide');
  for (const t of e.tickets) {
    if (typeof t !== 'object' || t === null) fail(422, 'Billet invalide');
    if (boundedNumber(t.price, 0, 100_000_000) === null) fail(422, 'Prix de billet invalide (nombre positif ou nul)');
    if (boundedNumber(t.quota, 0, 1_000_000, true) === null) fail(422, 'Quantité de billets invalide');
    if (t.maxPerOrder !== undefined && boundedNumber(t.maxPerOrder, 1, 100, true) === null) fail(422, 'Maximum par commande invalide');
    if (typeof t.name !== 'string' || !t.name.trim() || t.name.length > 100) fail(422, 'Nom de billet invalide');
    if (typeof t.id !== 'string' || !/^[\w-]{1,60}$/.test(t.id)) fail(422, 'Identifiant de billet invalide');
    for (const k of ['salesStart', 'salesEnd'] as const) if (t[k] !== undefined && Number.isNaN(Date.parse(String(t[k])))) fail(422, 'Date de vente invalide');
    const tiers = cleanTiers(t.tiers, Number(t.quota));
    if (tiers.error) fail(422, tiers.error);
    if (t.access !== undefined && !['venue', 'online', 'both'].includes(t.access)) fail(422, 'Accès du billet invalide');
  }
  if (new Set(e.tickets.map((t) => t.id)).size !== e.tickets.length) fail(422, 'Identifiants de billets en double');
  if (Number.isNaN(Date.parse(String(e.start))) || Number.isNaN(Date.parse(String(e.end)))) fail(422, 'Dates de l’événement invalides');
  // Lien de l'événement en ligne : https seulement (il est affiché comme lien cliquable aux participants)
  let online = e.online ?? null;
  if (online) {
    // Régie (OBS, encodeur) : pas de lien à saisir, si la plateforme a activé la réception vidéo
    const regie = online.regie === true && regieAvailable();
    const url = regie ? '' : safeWebUrl(online.url, { httpsOnly: true });
    if (!regie && !url) fail(422, 'Adresse de l’événement en ligne invalide (https://…)');
    online = { platform: str(online.platform, 40), url: url!, ...(regie ? { regie: true } : {}) };
    if (e.venue && e.tickets.every((t) => t.access === 'venue')) fail(422, 'Ajoutez au moins un billet qui donne accès au direct en ligne');
  }
  const existing = await one<{ organizer_id: string; data: EventItem }>(`select organizer_id, data from events where id = $1`, [e.id]);
  if (existing && existing.organizer_id !== orgId && c.user!.role !== 'admin') fail(403, 'Cet événement appartient à un autre organisateur');
  const wantsPrivate = e.private === true;
  const clash = await one(`select 1 from events where slug = $1 and id <> $2`, [e.slug, e.id ?? '']);
  // Jusqu'à 5 visuels (fichiers du site ou adresses https) ; le premier sert de visuel principal
  const images = (Array.isArray(e.images) ? e.images : []).filter((v): v is string => validCover(v) && !/gradient\(/.test(v)).slice(0, 5);
  const next: EventItem = {
    ...e,
    id: existing ? e.id : newId('e'),
    // Événement privé : l'adresse est un secret impossible à deviner (jamais déduite du titre) ; elle ne change que si l'organisateur le demande
    slug: wantsPrivate
      ? (existing?.data.private === true && existing.data.slug && e.rotateLink !== true ? existing.data.slug : `p-${randomBytes(10).toString('hex')}`)
      : existing?.data.private === true || clash || !e.slug ? `${slugify(e.title)}-${Math.random().toString(36).slice(2, 6)}` : slugify(e.slug),
    private: wantsPrivate ? true : undefined,
    rotateLink: undefined,
    organizerId: existing?.organizer_id ?? orgId,
    cover: images.length ? images[0]! : validCover(e.cover) ? e.cover : existing?.data.cover ?? 'linear-gradient(135deg, #1509F3 0%, #0C0640 100%)',
    images,
    // Pays du lieu (code à 2 lettres) : les participants de ce pays voient l'événement en premier
    venue: e.venue ? { ...e.venue, country: /^[A-Z]{2}$/.test(String(e.venue.country ?? '')) ? e.venue.country : undefined } : null,
    // Les ventes et les vues sont tenues par le serveur, pas par le formulaire
    views: existing?.data.views ?? 0,
    tickets: e.tickets.map((t) => ({ ...t, sold: existing?.data.tickets.find((x) => x.id === t.id)?.sold ?? 0, access: e.venue && online ? t.access : undefined, regularPrice: undefined, tierLeft: undefined, tierUntil: undefined, tiers: t.kind === 'free' ? undefined : cleanTiers(t.tiers, Number(t.quota)).tiers })),
    // Délai de remboursement (jours avant l'événement, 0 = aucun remboursement) : entier de 0 à 30, sinon le délai par défaut
    refundDays: typeof e.refundDays === 'number' && Number.isInteger(e.refundDays) && e.refundDays >= 0 && e.refundDays <= MAX_REFUND_DAYS ? e.refundDays : undefined,
    commentsEnabled: e.commentsEnabled === false ? false : undefined,
    // Contrôle sans connexion : option de l'organisateur (désactivée par défaut) ; la rotation est tenue par le serveur
    offlineCheckin: e.offlineCheckin === true ? true : undefined,
    offlineEpoch: existing?.data.offlineEpoch ?? 1,
    featured: existing?.data.featured ?? false,
    postponed: existing?.data.postponed,
    // Le boost (payant) n'est jamais modifiable par le formulaire
    boostedUntil: existing?.data.boostedUntil,
    online,
    // Statut : mêmes règles de modération que « changer le statut » (organisateur non vérifié → modération, événement refusé → renvoi en modération)
    status: await allowedStatus(c, e.status ?? 'draft', existing?.data.status, existing?.organizer_id ?? orgId, existing?.data.id),
  };
  await saveEventRow(next);
  await stampPublished(next.id);
  await act(c, orgId, existing ? 'Événement modifié' : 'Événement créé', next.title);
  await notifyEventChange(existing?.data, next);
  await safely(() => notifyWaitlist(next.id)); // quota augmenté : la liste d'attente est prévenue
  return next;
};

/**
 * Statut qu'un organisateur peut réellement donner à un événement. Les règles de modération s'appliquent partout où le statut change
 * (jamais seulement dans le formulaire) : un organisateur non vérifié passe par la modération, un événement refusé par
 * l'administration ne se republie pas seul (il peut être corrigé puis renvoyé en modération), l'administration décide librement.
 */
async function allowedStatus(c: Ctx, wanted: EventItem['status'], current: EventItem['status'] | undefined, organizerId: string, eventId?: string): Promise<EventItem['status']> {
  if (c.user!.role === 'admin') return wanted;
  // Après un versement (demandé, en cours ou fait), l'argent a quitté la plateforme : l'annulation passe par l'administration
  if (wanted === 'cancelled' && current !== 'cancelled' && eventId && (await one(`select 1 from payouts where data->>'eventId' = $1 and status in ('requested','processing','paid') limit 1`, [eventId])))
    fail(409, 'Un versement a déjà été demandé ou fait pour cet événement : contactez l’administration pour l’annuler.', 'cancel_after_payout');
  if (!['draft', 'published', 'pending', 'cancelled', 'ended'].includes(wanted)) fail(422, 'Statut invalide');
  if (wanted !== 'published') return current === 'rejected' && !['draft', 'pending'].includes(wanted) ? 'rejected' : wanted;
  if (current === 'published') return 'published';
  if (current === 'rejected') return 'pending';
  const verified = await one<{ v: boolean }>(`select (data->>'verified')::boolean as v from organizers where id = $1`, [organizerId]);
  return verified?.v ? 'published' : 'pending';
}

const setEventStatus: Handler = async (c) => {
  const orgId = org(c, 'events');
  requireVerified(c.user!);
  const wanted = str(c.body.status, 20) as EventItem['status'];
  if (!['draft', 'published', 'cancelled', 'ended', 'pending'].includes(wanted)) fail(422, 'Statut invalide');
  const e = await eventById(c.params.id);
  if (!e || (e.organizerId !== orgId && c.user!.role !== 'admin')) fail(404, 'Événement introuvable');
  const status = await allowedStatus(c, wanted, e!.status, e!.organizerId, e!.id);
  await saveEventRow({ ...e!, status });
  await stampPublished(e!.id);
  await act(c, orgId, 'Statut d’événement modifié', `${e!.title} → ${status}`);
  await notifyEventChange(e!, { ...e!, status });
  return { status };
};

/**
 * Report d'un événement : nouvelle date et motif. Tous les détenteurs d'un billet sont prévenus (boîte de notifications et
 * téléphone) et peuvent demander un remboursement pendant le délai prévu par les conditions (7 jours par défaut).
 */
const postponeEvent: Handler = async (c) => {
  const orgId = org(c, 'events');
  requireVerified(c.user!);
  const e = await eventById(c.params.id);
  if (!e || (e.organizerId !== orgId && c.user!.role !== 'admin')) fail(404, 'Événement introuvable');
  if (!['published', 'pending'].includes(e!.status)) fail(409, 'Seul un événement publié peut être reporté');
  const local = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
  const start = str(c.body.start, 19);
  const end = str(c.body.end, 19);
  const reason = str(c.body.reason, 500).trim();
  if (!local.test(start) || !local.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) fail(422, 'Indiquez la nouvelle date de début et de fin');
  if (end <= start) fail(422, 'La fin doit être après le début');
  if (start.slice(0, 16) <= new Date().toISOString().slice(0, 16)) fail(422, 'La nouvelle date doit être à venir');
  if (start.slice(0, 16) === e!.start.slice(0, 16)) fail(422, 'La nouvelle date doit être différente de l’ancienne');
  if (reason.length < 10) fail(422, 'Expliquez la raison du report (10 caractères au moins)');
  if (c.user!.role !== 'admin' && (await one(`select 1 from payouts where data->>'eventId' = $1 and status in ('requested','processing','paid') limit 1`, [e!.id])))
    fail(409, 'Un versement a déjà été demandé ou fait pour cet événement : contactez l’administration pour le reporter.');
  await rateLimit(`postpone:${e!.id}`, 3, 24 * 60);
  // Les ventes ouvertes jusqu'à l'événement restent ouvertes jusqu'à la nouvelle date
  const tickets = e!.tickets.map((t) => (t.salesEnd && t.salesEnd.slice(0, 16) >= e!.start.slice(0, 16) ? { ...t, salesEnd: start } : t));
  const next: EventItem = { ...e!, start, end, tickets, postponed: { from: e!.start, at: new Date().toISOString(), reason } };
  await saveEventRow(next);
  await act(c, orgId, 'Événement reporté', `${e!.title} → ${start.slice(0, 16).replace('T', ' ')}`);
  const when = `${start.slice(8, 10)}/${start.slice(5, 7)}/${start.slice(0, 4)} à ${start.slice(11, 16)}`;
  let sent = 0;
  await safely(async () => { sent = await notifyHolders(e!.id, { title: 'Événement reporté', body: `${e!.title} : nouvelle date le ${when}. Motif : ${reason}`.slice(0, 500), url: eventPath(next), channel: 'tickets' }); });
  return { event: next, sent, holders: (await holderUserIds(e!.id)).length };
};

/** Efface les commandes d'un événement avec tout ce qui s'y rattache (billets, reventes, remboursements, litiges). */
async function purgeOrders(q: Q, where: string, params: unknown[]) {
  await q.query(`delete from resale_listings where ticket_id in (select id from tickets where order_id in (select id from orders where ${where}))`, params);
  await q.query(`delete from tickets where order_id in (select id from orders where ${where})`, params);
  await q.query(`delete from refunds where order_id in (select id from orders where ${where})`, params);
  await q.query(`delete from disputes where order_id in (select id from orders where ${where})`, params);
  await q.query(`delete from orders where ${where}`, params);
}

const deleteEvent: Handler = async (c) => {
  const orgId = org(c, 'events');
  const isAdmin = c.user!.role === 'admin';
  const e = await eventById(c.params.id);
  if (!e || (e.organizerId !== orgId && !isAdmin)) fail(404, 'Événement introuvable');
  const holders = isAdmin ? { emails: await holderEmails(e!.id), users: await holderUserIds(e!.id) } : null;
  await tx(async (q) => {
    const sold = await one<{ n: string }>(`select count(*) as n from tickets where event_id = $1`, [e!.id], q);
    // Un organisateur ne peut pas effacer un événement qui a déjà des billets : il doit l'annuler (remboursements)
    if (!isAdmin && Number(sold?.n ?? 0) > 0) fail(409, 'Des billets ont été vendus : annulez l’événement plutôt que de le supprimer');
    await q.query(`delete from resale_listings where event_id = $1`, [e!.id]);
    await q.query(`delete from tickets where event_id = $1`, [e!.id]);
    await q.query(`delete from refunds where order_id in (select id from orders where event_id = $1)`, [e!.id]);
    await q.query(`delete from disputes where order_id in (select id from orders where event_id = $1)`, [e!.id]);
    await q.query(`delete from orders where event_id = $1`, [e!.id]);
    await q.query(`delete from reports where event_id = $1`, [e!.id]);
    await q.query(`delete from events where id = $1`, [e!.id]);
  });
  await act(c, orgId, 'Événement supprimé', e!.title);
  if (isAdmin) await audit(c, 'Événement supprimé', e!.title);
  if (holders && (holders.emails.length || holders.users.length))
    await notifyDeletion({
      title: 'Événement supprimé',
      body: `${e!.title} a été supprimé : vos billets ne sont plus valables.`,
      adminBody: `Événement « ${e!.title} » supprimé (${holders.emails.length} détenteur(s) prévenu(s))`,
      emails: holders.emails, userIds: holders.users, url: '/',
    });
  return null;
};

const deleteOrder: Handler = async (c) => {
  admin(c);
  const o = (await docs<Order>(`select data from orders where id = $1`, [c.params.id]))[0];
  if (!o) fail(404, 'Commande introuvable');
  const orderUser = await one<{ user_id: string | null }>(`select user_id from orders where id = $1 and user_id is not null`, [c.params.id]);
  await tx(async (q) => {
    // Les places redeviennent disponibles
    const ev = await eventById(o!.eventId, q);
    if (ev && ['paid', 'pending'].includes(o!.status)) {
      const tickets = ev.tickets.map((t) => release(t, qtyOf(o!, t.id), o!.status));
      await saveEventRow({ ...ev, tickets }, q);
    }
    await purgeOrders(q, 'id = $1', [o!.id]);
  });
  await safely(() => notifyWaitlist(o!.eventId));
  await audit(c, 'Commande supprimée', o!.id);
  const ev = await eventById(o!.eventId);
  await notifyDeletion({
    title: 'Commande supprimée',
    body: `Votre commande pour ${ev?.title ?? 'un événement'} a été supprimée : vos billets ne sont plus valables.`,
    adminBody: `Commande ${o!.id} (${o!.buyerName}, ${o!.buyerEmail}) supprimée${ev ? ` — ${ev.title}` : ''}`,
    emails: [o!.buyerEmail], userIds: orderUser ? [orderUser.user_id as string] : [], url: ev ? eventPath(ev) : '/',
  });
  return null;
};

/** Adresses qu'un organisateur ne peut pas prendre : pages du site et de son espace (/organisateur/…). */
const RESERVED_SLUGS = new Set([
  'evenements', 'participants', 'checkin', 'codes-promo', 'remboursements', 'marketing', 'emails', 'ambassadeurs', 'avis', 'equipe', 'versements',
  'parametres', 'verification', 'abonnement', 'analyses', 'calendrier', 'modeles', 'activite', 'support', 'finances', 'api', 'liens', 'nouveau', 'admin', 'api', 'connexion', 'inscription', 'explorer', 'revente', 'compte', 'billets',
  'favoris', 'notifications', 'cgu', 'confidentialite', 'event509', 'support', 'aide',
]);
const socialUrl = (v: unknown) => {
  const u = str(v, 200);
  return /^https:\/\/[^\s"'<>]+$/.test(u) ? u : '';
};

/** Site web de l'organisateur : adresse http(s) valide ou vide (affichée comme lien cliquable : jamais « javascript: »). */
function websiteOf(v: unknown, old?: string) {
  if (v === undefined) return old;
  if (typeof v === 'string' && !v.trim()) return '';
  const url = safeWebUrl(v, { max: 200 });
  if (!url) fail(422, 'Adresse du site invalide (https://…)');
  return url!;
}

const saveOrganizer: Handler = async (c) => {
  const orgId = org(c, 'settings');
  const cur = (await docs<Organizer>(`select data from organizers where id = $1`, [orgId]))[0];
  if (!cur) fail(404, 'Organisation introuvable');
  const p = c.body as Partial<Organizer>;
  // Un champ absent de la demande est conservé tel quel (ex. envoi du logo seul)
  const keep = (v: unknown, max: number, old?: string) => (v === undefined ? old : str(v, max));
  // L'état de vérification, la date de certification et les anciens liens ne viennent jamais du formulaire
  const next: Organizer = {
    ...cur!, name: str(p.name, 80) || cur!.name, bio: keep(p.bio, 1000, cur!.bio), website: websiteOf(p.website, cur!.website),
    instagram: keep(p.instagram, 60, cur!.instagram), city: keep(p.city, 60, cur!.city) || cur!.city,
    logo: p.logo === '' ? undefined : validCover(p.logo) ? p.logo : cur!.logo,
  };
  // Bannière : un dégradé est libre ; une image personnelle, la couleur de marque, les réseaux et l'adresse sont des avantages premium
  const wantsPremium = (p.cover !== undefined && validCover(p.cover) && !p.cover.includes('gradient(')) || p.brandColor !== undefined || p.socials !== undefined
    || (p.slug !== undefined && p.slug !== cur!.slug);
  if (p.cover !== undefined) {
    if (!validCover(p.cover)) fail(422, 'Image de bannière invalide');
    next.cover = p.cover;
  }
  if (wantsPremium && !(await benefitsFor(orgId)).includes('page')) fail(403, 'La page professionnelle est réservée aux organisateurs vérifiés');
  let slug = cur!.slug;
  if (p.brandColor !== undefined) {
    const col = str(p.brandColor, 7);
    if (col && !readableBrand(col)) fail(422, 'Choisissez une couleur plus foncée : le texte blanc des boutons doit rester lisible');
    next.brandColor = col || undefined;
  }
  if (p.socials !== undefined) {
    const so = (p.socials ?? {}) as NonNullable<Organizer['socials']>;
    next.socials = { facebook: socialUrl(so.facebook), tiktok: socialUrl(so.tiktok), youtube: socialUrl(so.youtube), linkedin: socialUrl(so.linkedin), x: socialUrl(so.x) };
    for (const k of Object.keys(next.socials) as (keyof typeof next.socials)[]) if (!next.socials[k]) delete next.socials[k];
  }
  if (p.slug !== undefined && p.slug !== cur!.slug) {
    const wanted = str(p.slug, 40).toLowerCase();
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(wanted) || wanted.length < 3) fail(422, 'Adresse invalide : 3 à 40 caractères, lettres minuscules, chiffres et tirets');
    if (RESERVED_SLUGS.has(wanted)) fail(422, 'Cette adresse est réservée');
    if (await one(`select 1 from organizers where id <> $2 and (slug = $1 or data->'oldSlugs' ? $1)`, [wanted, orgId])) fail(409, 'Cette adresse est déjà prise');
    next.oldSlugs = [...new Set([cur!.slug, ...(cur!.oldSlugs ?? [])])].slice(0, 5);
    next.slug = wanted;
    slug = wanted;
  }
  await upsert('organizers', { id: next.id, slug, data: { ...next, slug } });
  return { ...next, slug };
};

async function orgTickets(orgId: string, eventId?: string) {
  return docs<IssuedTicket & { phone?: string; purchasedAt?: string; amount?: number }>(
    `select t.data from tickets t join events e on e.id = t.event_id
     where e.organizer_id = $1 and ($2 = '' or t.event_id = $2) and t.status in ('valid','used','resale')
     order by t.data->>'purchasedAt' desc nulls last`, [orgId, eventId ?? '']);
}

const attendees: Handler = async (c) => {
  // Le check-in hors ligne télécharge aussi cette liste
  const u = auth(c);
  const full = u.role === 'admin' || effectivePerms(u).includes('attendees');
  const orgId = org(c, full ? 'attendees' : 'checkin');
  const evs = await docs<EventItem>(`select data from events where organizer_id = $1`, [orgId]);
  const byId = new Map(evs.map((e) => [e.id, e]));
  const list = (await orgTickets(orgId, c.query.eventId)).map((t) => toAttendee(t, byId.get(t.eventId)));
  if (full) return list;
  // Contrôle d'entrée seulement : le strict nécessaire pour valider hors ligne (ni email, ni téléphone, ni montant)
  return list.map((a) => ({ ...a, email: '', phone: '', amount: 0, orderId: '' }));
};

/** Code d'un billet lu à l'entrée : le QR contient le code du billet (anciens QR « code.jeton » acceptés). */
const scanCode = (raw: string) => raw.split('.')[0]!.trim().toUpperCase();

const checkin: Handler = async (c) => {
  const orgId = org(c, 'checkin');
  const eventId = str(c.body.eventId, 60);
  const code = scanCode(str(c.body.code, 90));
  // Mise à jour atomique : un billet ne peut être validé qu'une seule fois, même avec deux scanners
  const done = await one<{ data: IssuedTicket }>(
    `update tickets t set status = 'used', checked_in_at = now(),
       data = t.data || jsonb_build_object('status', 'used', 'checkedInAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'checkedInBy', $4::text, 'checkedInByName', $5::text)
     from events e where e.id = t.event_id and e.organizer_id = $1 and t.code = $2 and t.status = 'valid' and ($3 = '' or t.event_id = $3) and ${NOT_ONLINE_ONLY_SQL}
     returning t.data`, [orgId, code, eventId, c.user!.id, ((c.user!.data.name as string) ?? c.user!.email).slice(0, 80)]);
  const ev = async (id: string) => (await eventById(id)) ?? undefined;
  if (done) {
    await act(c, orgId, 'Entrée validée', done.data.code);
    await fireWebhooks(orgId, 'ticket.checked_in', { ticketId: done.data.id, eventId: done.data.eventId, checkedInAt: done.data.checkedInAt });
    return { ok: true, attendee: toAttendee(done.data, await ev(done.data.eventId)) };
  }
  const t = (await docs<IssuedTicket>(
    `select t.data from tickets t join events e on e.id = t.event_id where e.organizer_id = $1 and t.code = $2`, [orgId, code]))[0];
  if (!t) return { ok: false, reason: 'unknown' };
  const a = toAttendee(t, await ev(t.eventId));
  if (eventId && t.eventId !== eventId) return { ok: false, reason: 'wrong_event', attendee: a };
  // Billet « en ligne seulement » : il ne donne pas l'entrée sur place
  if (a.onlineOnly) return { ok: false, reason: 'online_only', attendee: a };
  if (t.status === 'used') return { ok: false, reason: 'used', attendee: a };
  return { ok: false, reason: 'inactive', attendee: a };
};

/**
 * Contrôle sans connexion : option choisie par l'organisateur (problème de réseau sur place). Indique si l'équipe peut garder la liste
 * des participants sur ses téléphones, et la « clé » en cours (rotation) : après un changement de clé, les téléphones effacent leur copie
 * et en téléchargent une nouvelle ; les entrées d'une ancienne clé sont refusées à la synchronisation.
 */
const checkinOffline: Handler = async (c) => {
  const orgId = org(c, 'checkin');
  const e = await eventById(str(c.query.eventId, 60));
  if (!e || e.organizerId !== orgId) fail(404, 'Événement introuvable');
  // La copie locale n'est valable que jusqu'à 12 h après la fin de l'événement
  const until = new Date(Date.parse(e!.end) + 12 * 3600_000).toISOString();
  return { enabled: e!.offlineCheckin === true, epoch: e!.offlineEpoch ?? 1, expiresAt: until };
};

/** Rotation : change la clé du contrôle sans connexion (téléphone perdu ou volé, équipe renouvelée). Les copies de la liste sont effacées au prochain contact. */
const rotateOffline: Handler = async (c) => {
  const orgId = org(c, 'events');
  const e = await eventById(c.params.id!);
  if (!e || e.organizerId !== orgId) fail(404, 'Événement introuvable');
  const next = { ...e!, offlineEpoch: (e!.offlineEpoch ?? 1) + 1 };
  await saveEventRow(next);
  await act(c, orgId, 'Clé du contrôle sans connexion changée', e!.title);
  return { epoch: next.offlineEpoch };
};

/**
 * Synchronisation des entrées validées hors ligne : chaque scan est rejoué dans l'ordre où il a eu lieu. Premier arrivé, premier servi :
 * si un autre scanner avait déjà validé le billet, l'entrée est signalée comme DOUBLON (avec l'heure et l'agent de la première), jamais perdue.
 */
const checkinSync: Handler = async (c) => {
  const orgId = org(c, 'checkin');
  const u = c.user!;
  const raw = Array.isArray(c.body.scans) ? (c.body.scans as { code?: unknown; at?: unknown; eventId?: unknown; device?: unknown }[]) : [];
  const epoch = Number(c.body.epoch);
  if (!raw.length || raw.length > 300) fail(422, 'Envoyez entre 1 et 300 entrées à la fois');
  await rateLimit(`checkin-sync:${u.id}`, 60, 60);
  const now = Date.now();
  const scans = raw.map((x) => ({ raw: str(x.code, 90), eventId: str(x.eventId, 60), device: str(x.device, 40), at: Date.parse(String(x.at)) }))
    .map((x) => ({ ...x, at: Number.isFinite(x.at) && x.at <= now + 5 * 60_000 && x.at > now - 5 * 86_400_000 ? Math.min(x.at, now) : now }))
    .sort((a, b) => a.at - b.at);
  const agentName = ((u.data.name as string) ?? u.email).slice(0, 80);
  const results: { code: string; result: 'accepted' | 'duplicate' | 'unknown' | 'invalid' | 'inactive' | 'wrong_event'; firstAt?: string; firstBy?: string; reason?: string }[] = [];
  const evs = new Map<string, EventItem | null>();
  for (const s of scans) {
    const code = scanCode(s.raw);
    if (!evs.has(s.eventId)) evs.set(s.eventId, s.eventId ? await eventById(s.eventId) : null);
    const ev0 = evs.get(s.eventId);
    // Le contrôle sans connexion doit être activé par l'organisateur, avec la clé en cours
    if (!ev0 || ev0.organizerId !== orgId || ev0.offlineCheckin !== true) { results.push({ code, result: 'invalid', reason: 'offline_disabled' }); continue; }
    if (epoch !== (ev0.offlineEpoch ?? 1)) { results.push({ code, result: 'invalid', reason: 'key_changed' }); continue; }
    const scan = { code };
    const done = await one<{ data: IssuedTicket }>(
      `update tickets t set status = 'used', checked_in_at = to_timestamp($6::double precision / 1000.0),
         data = t.data || jsonb_build_object('status', 'used', 'checkedInAt', to_char(to_timestamp($6::double precision / 1000.0) at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'checkedInBy', $4::text, 'checkedInByName', $5::text, 'checkedInOffline', true)
       from events e where e.id = t.event_id and e.organizer_id = $1 and t.code = $2 and t.status = 'valid' and ($3 = '' or t.event_id = $3) and ${NOT_ONLINE_ONLY_SQL}
       returning t.data`, [orgId, scan.code, s.eventId, u.id, agentName, s.at]);
    if (done) {
      await fireWebhooks(orgId, 'ticket.checked_in', { ticketId: done.data.id, eventId: done.data.eventId, checkedInAt: done.data.checkedInAt });
        results.push({ code: scan.code, result: 'accepted' });
      continue;
    }
    const t = (await docs<IssuedTicket & { checkedInByName?: string }>(`select t.data from tickets t join events e on e.id = t.event_id where e.organizer_id = $1 and t.code = $2`, [orgId, scan.code]))[0];
    if (!t) { results.push({ code: scan.code, result: 'unknown' }); continue; }
    if (s.eventId && t.eventId !== s.eventId) { results.push({ code: scan.code, result: 'wrong_event' }); continue; }
    if (ev0.venue && ev0.tickets.find((x) => x.id === t.ticketTypeId)?.access === 'online') { results.push({ code: scan.code, result: 'invalid', reason: 'online_only' }); continue; }
    if (t.status === 'used') {
      await db().query(`insert into checkin_conflicts (id, event_id, ticket_id, by_user, at, first_at, first_by) values ($1,$2,$3,$4,to_timestamp($5::double precision / 1000.0),$6,$7)`,
        [newId('cc'), t.eventId, t.id, u.id, s.at, t.checkedInAt ?? null, t.checkedInByName ?? null]);
      results.push({ code: scan.code, result: 'duplicate', firstAt: t.checkedInAt, firstBy: t.checkedInByName });
    } else results.push({ code: scan.code, result: 'inactive' });
  }
  await act(c, orgId, 'Entrées synchronisées', `${results.filter((r) => r.result === 'accepted').length}/${results.length}`);
  return { results, accepted: results.filter((r) => r.result === 'accepted').length, duplicates: results.filter((r) => r.result === 'duplicate').length, refused: results.filter((r) => r.result === 'invalid').length };
};

/**
 * Entrées en direct d'un événement : compteurs, rythme minute par minute (60 dernières minutes), répartition par billet et
 * par agent, dernières entrées. Aucune donnée d'acheteur au-delà de « Prénom N. » (déjà visible de l'agent au scan).
 * Le site et l'application relisent cette route toutes les quelques secondes (pas de connexion permanente sur Vercel).
 */
const eventLive: Handler = async (c) => {
  const orgId = org(c, 'checkin');
  const e = await eventById(c.params.id);
  if (!e || (e.organizerId !== orgId && c.user!.role !== 'admin')) fail(404, 'Événement introuvable');
  const ev = e!;
  const rows = await all<{ type_id: string; status: string; n: string }>(
    `select t.data->>'ticketTypeId' as type_id, t.status, count(*) as n from tickets t
     where t.event_id = $1 and t.status in ('valid','used','resale') group by 1, 2`, [ev.id]);
  const door = doorTypes(ev);
  const types = ev.tickets.filter((tt) => door.includes(tt.id)).map((tt) => {
    const mine = rows.filter((r) => r.type_id === tt.id);
    const entered = mine.filter((r) => r.status === 'used').reduce((a, r) => a + Number(r.n), 0);
    const total = mine.reduce((a, r) => a + Number(r.n), 0);
    return { id: tt.id, name: tt.name, entered, total };
  });
  const entered = types.reduce((a, x) => a + x.entered, 0);
  const total = types.reduce((a, x) => a + x.total, 0);
  const perMinute = await all<{ m: Date; n: string }>(
    `select date_trunc('minute', t.checked_in_at) as m, count(*) as n from tickets t
     where t.event_id = $1 and t.data->>'ticketTypeId' = any($2) and t.status = 'used' and t.checked_in_at > now() - interval '60 minutes' group by 1`, [ev.id, door]);
  const now = Date.now();
  const series = Array.from({ length: 60 }, (_, i) => {
    const minute = new Date(Math.floor(now / 60000) * 60000 - (59 - i) * 60000);
    const hit = perMinute.find((r) => r.m.getTime() === minute.getTime());
    return { at: minute.toISOString(), n: hit ? Number(hit.n) : 0 };
  });
  const agents = await all<{ id: string | null; name: string; scans: string; last: Date }>(
    `select t.data->>'checkedInBy' as id, coalesce(t.data->>'checkedInByName', 'Inconnu') as name, count(*) as scans, max(t.checked_in_at) as last
     from tickets t where t.event_id = $1 and t.data->>'ticketTypeId' = any($2) and t.status = 'used' group by 1, 2 order by scans desc limit 20`, [ev.id, door]);
  const recent = await all<{ holder: string | null; type_id: string | null; at: Date; agent: string | null }>(
    `select t.data->>'holderName' as holder, t.data->>'ticketTypeId' as type_id, t.checked_in_at as at, t.data->>'checkedInByName' as agent
     from tickets t where t.event_id = $1 and t.data->>'ticketTypeId' = any($2) and t.status = 'used' and t.checked_in_at is not null order by t.checked_in_at desc limit 10`, [ev.id, door]);
  const short = (n: string | null) => {
    const w = (n ?? '').trim().split(/\s+/).filter(Boolean);
    return w.length > 1 ? `${w[0]} ${w[w.length - 1]![0]!.toUpperCase()}.` : w[0] ?? '';
  };
  return {
    eventId: ev.id, title: ev.title, at: new Date(now).toISOString(),
    entered, total, remaining: Math.max(0, total - entered),
    last5: series.slice(-5).reduce((a, x) => a + x.n, 0),
    last15: series.slice(-15).reduce((a, x) => a + x.n, 0),
    series, types,
    duplicates: Number((await one<{ n: string }>(`select count(*) as n from checkin_conflicts where event_id = $1`, [ev.id]))?.n ?? 0),
    agents: agents.map((a) => ({ id: a.id, name: a.name, scans: Number(a.scans), last: a.last?.toISOString() ?? null })),
    recent: recent.map((r) => ({ name: short(r.holder), type: ev.tickets.find((tt) => tt.id === r.type_id)?.name ?? '', at: r.at.toISOString(), agent: r.agent ?? '' })),
  };
};

/** Suivi des équipes (avantage « équipes avancées ») : entrées par agent et journal d'activité. */
const teamActivity: Handler = async (c) => {
  const orgId = org(c, 'team');
  await needTeamPerk(orgId);
  const agents = await all<{ id: string | null; name: string; scans: string; last: Date; event_id: string }>(
    `select t.data->>'checkedInBy' as id, coalesce(t.data->>'checkedInByName', 'Inconnu') as name, count(*) as scans, max(t.checked_in_at) as last, t.event_id
     from tickets t join events e on e.id = t.event_id where e.organizer_id = $1 and t.status = 'used' and ${NOT_ONLINE_ONLY_SQL} group by 1, 2, t.event_id order by scans desc limit 500`, [orgId]);
  const events = new Map((await docs<EventItem>(`select data from events where organizer_id = $1`, [orgId])).map((e) => [e.id, e.title]));
  const logs = await all<{ id: string; at: Date; user_id: string | null; user_name: string; action: string; target: string | null }>(
    `select id, at, user_id, user_name, action, target from activity_log where organizer_id = $1 and ($2 = '' or user_id = $2) order by at desc limit 200`, [orgId, str(c.query.user, 60)]);
  const members = await all<{ id: string; email: string; team_role: TeamRole | null; data: { name?: string } }>(`select id, email, team_role, data from users where organizer_id = $1`, [orgId]);
  return {
    members: members.map((m) => ({ id: m.id, name: m.data.name ?? m.email, role: m.team_role })),
    agents: agents.map((a) => ({ id: a.id, name: a.name, scans: Number(a.scans), last: a.last?.toISOString() ?? null, eventId: a.event_id, event: events.get(a.event_id) ?? '' })),
    logs: logs.map((l) => ({ id: l.id, at: l.at.toISOString(), userId: l.user_id, user: l.user_name, action: l.action, target: l.target ?? '' })),
  };
};

/** Recherche d'un billet à l'entrée, sans rien modifier : l'organisateur vérifie qui entre, puis valide. */
const checkinLookup: Handler = async (c) => {
  const orgId = org(c, 'checkin');
  const eventId = str(c.body.eventId, 60);
  const code = scanCode(str(c.body.code, 90));
  const t = (await docs<IssuedTicket>(
    `select t.data from tickets t join events e on e.id = t.event_id where e.organizer_id = $1 and t.code = $2`, [orgId, code]))[0];
  if (!t) return { ok: false, reason: 'unknown' };
  const a = toAttendee(t, (await eventById(t.eventId)) ?? undefined);
  if (eventId && t.eventId !== eventId) return { ok: false, reason: 'wrong_event', attendee: a };
  // Billet « en ligne seulement » : il ne donne pas l'entrée sur place
  if (a.onlineOnly) return { ok: false, reason: 'online_only', attendee: a };
  if (t.status === 'used') return { ok: false, reason: 'used', attendee: a };
  if (t.status !== 'valid') return { ok: false, reason: 'inactive', attendee: a };
  return { ok: true, attendee: a };
};

const eventStats: Handler = async (c) => {
  const orgId = org(c, 'dashboard');
  const e = await eventById(c.params.id);
  if (!e || (e.organizerId !== orgId && c.user!.role !== 'admin')) fail(404, 'Événement introuvable');
  const tickets = await orgTickets(e!.organizerId, e!.id);
  const orders = await docs<Order>(`select data from orders where event_id = $1 and status = 'paid'`, [e!.id]);
  const daily = Array.from({ length: 14 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (13 - i));
    const day = d.toISOString().slice(0, 10);
    return { date: day, tickets: orders.filter((o) => o.createdAt.slice(0, 10) === day).reduce((a, o) => a + o.items.reduce((x, it) => x + it.qty, 0), 0) };
  });
  const viaAmb = orders.filter((o) => o.referral).length;
  const total = orders.length || 1;
  return {
    event: e,
    byType: e!.tickets.map((t) => ({ id: t.id, name: t.name, sold: t.sold, quota: t.quota, revenue: t.sold * t.price })),
    daily,
    sources: [
      { label: 'Ambassadeurs', share: viaAmb / total },
      { label: 'Direct', share: (total - viaAmb) / total },
    ].filter((s) => s.share > 0),
    checkins: { done: tickets.filter((t) => t.status === 'used' && doorTypes(e!).includes(t.ticketTypeId)).length, total: tickets.filter((t) => doorTypes(e!).includes(t.ticketTypeId)).length },
    views: e!.views,
  };
};

/**
 * Rapport après événement : ventes, présence, pic d'arrivée, avis et communauté, nouveaux acheteurs et fidèles.
 * Disponible dès que l'événement a commencé (avec des chiffres provisoires tant qu'il n'est pas fini).
 */
const eventReport: Handler = async (c) => {
  const orgId = org(c, 'dashboard');
  const e = await eventById(c.params.id);
  if (!e || (e.organizerId !== orgId && c.user!.role !== 'admin')) fail(404, 'Événement introuvable');
  const ev = e!;
  const orders = await docs<Order>(`select data from orders where event_id = $1 and status in ('paid', 'partially_refunded')`, [ev.id]);
  const refunded = Number((await one<{ n: string }>(`select count(*) as n from orders where event_id = $1 and status in ('refunded', 'partially_refunded')`, [ev.id]))?.n ?? 0);
  const qty = (o: Order) => o.items.reduce((a, it) => a + it.qty, 0);
  const days = new Map<string, number>();
  for (const o of orders) days.set(o.createdAt.slice(0, 10), (days.get(o.createdAt.slice(0, 10)) ?? 0) + qty(o));
  const daily = [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, tickets]) => ({ date, tickets }));
  const buyers = await one<{ total: string; back: string }>(
    `select count(distinct lower(o.buyer_email)) as total,
            count(distinct lower(o.buyer_email)) filter (where exists (
              select 1 from orders p join events pe on pe.id = p.event_id
               where lower(p.buyer_email) = lower(o.buyer_email) and pe.organizer_id = $2 and pe.id <> $1 and p.status in ('paid', 'partially_refunded') and p.created_at < o.created_at)) as back
       from orders o where o.event_id = $1 and o.status in ('paid', 'partially_refunded')`, [ev.id, ev.organizerId]);
  const tk = await one<{ total: string; entered: string; offline: string; first: Date | null; last: Date | null }>(
    `select count(*) as total, count(*) filter (where status = 'used') as entered, count(*) filter (where status = 'used' and data->>'checkedInOffline' = 'true') as offline,
            min(checked_in_at) as first, max(checked_in_at) as last
       from tickets where event_id = $1 and data->>'ticketTypeId' = any($2) and status in ('valid', 'used')`, [ev.id, doorTypes(ev)]);
  const buckets = await all<{ at: Date; n: string }>(
    `select date_trunc('hour', checked_in_at) + floor(extract(minute from checked_in_at) / 30) * interval '30 minutes' as at, count(*) as n
       from tickets where event_id = $1 and data->>'ticketTypeId' = any($2) and status = 'used' and checked_in_at is not null group by 1 order by 1`, [ev.id, doorTypes(ev)]);
  const peak = buckets.reduce<{ at: Date; n: number } | null>((m, b) => (!m || Number(b.n) > m.n ? { at: b.at, n: Number(b.n) } : m), null);
  const rating = await one<{ avg: string | null; n: string }>(`select avg(rating) as avg, count(*) as n from reviews where event_id = $1`, [ev.id]);
  const comments = Number((await one<{ n: string }>(`select count(*) as n from event_comments where event_id = $1 and not hidden`, [ev.id]))?.n ?? 0);
  const photos = Number((await one<{ n: string }>(`select count(*) as n from event_photos where event_id = $1 and not hidden`, [ev.id]))?.n ?? 0);
  const dup = Number((await one<{ n: string }>(`select count(*) as n from checkin_conflicts where event_id = $1`, [ev.id]))?.n ?? 0);
  const gross = orders.reduce((a, o) => a + (o.subtotal - o.discount), 0);
  const total = Number(tk?.total ?? 0);
  const entered = Number(tk?.entered ?? 0);
  return {
    event: { id: ev.id, slug: ev.slug, title: ev.title, start: ev.start, end: ev.end, status: ev.status, currency: ev.currency },
    ended: Date.parse(ev.end) < Date.now(),
    sales: {
      orders: orders.length, tickets: orders.reduce((a, o) => a + qty(o), 0), gross: Math.round(gross * 100) / 100, discounts: Math.round(orders.reduce((a, o) => a + o.discount, 0) * 100) / 100,
      refundedOrders: refunded, viaPromo: orders.filter((o) => o.promoCode).length, viaAmbassador: orders.filter((o) => o.referral).length,
      byType: ev.tickets.map((t) => ({ id: t.id, name: t.name, sold: t.sold, quota: t.quota, price: t.price })), daily,
      buyers: Number(buyers?.total ?? 0), returningBuyers: Number(buyers?.back ?? 0),
    },
    attendance: {
      tickets: total, entered, noShow: Math.max(0, total - entered), rate: total ? entered / total : 0,
      firstEntry: tk?.first?.toISOString() ?? null, lastEntry: tk?.last?.toISOString() ?? null,
      peakAt: peak?.at.toISOString() ?? null, peakCount: peak?.n ?? 0, offlineEntries: Number(tk?.offline ?? 0), duplicates: dup,
      series: buckets.map((b) => ({ at: b.at.toISOString(), n: Number(b.n) })),
    },
    community: { rating: rating?.avg ? Math.round(Number(rating.avg) * 10) / 10 : null, ratings: Number(rating?.n ?? 0), comments, photos, views: ev.views ?? 0 },
  };
};

/** Ventes des 7 derniers jours et dernières commandes (tableau de bord organisateur). */
const orgSales: Handler = async (c) => {
  const orgId = org(c, 'dashboard');
  const orders = await docs<Order>(
    `select o.data from orders o join events e on e.id = o.event_id
     where e.organizer_id = $1 and o.status = 'paid' and o.created_at > now() - interval '8 days' order by o.created_at desc`, [orgId]);
  const evs = new Map((await docs<EventItem>(`select data from events where organizer_id = $1`, [orgId])).map((e) => [e.id, e]));
  const week = Array.from({ length: 7 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (6 - i));
    const day = d.toISOString().slice(0, 10);
    const inDay = orders.filter((o) => o.createdAt.slice(0, 10) === day);
    return {
      date: day,
      tickets: inDay.reduce((a, o) => a + o.items.reduce((x, it) => x + it.qty, 0), 0),
      revenue: Math.round(inDay.reduce((a, o) => a + (o.currency === 'USD' ? (o.subtotal - o.discount) * USD_TO_HTG : o.subtotal - o.discount), 0)),
    };
  });
  const recent = orders.slice(0, 8).map((o) => ({
    id: o.id,
    who: o.buyerName.replace(/^(\S+)\s+(\S).*$/, '$1 $2.'),
    type: evs.get(o.eventId)?.tickets.find((t) => t.id === o.items[0]?.ticketTypeId)?.name ?? '',
    qty: o.items.reduce((a, it) => a + it.qty, 0),
    amount: Math.round(o.currency === 'USD' ? o.total * USD_TO_HTG : o.total),
  }));
  return { week, recent };
};

// ---------- Fichiers et vérification de l'organisateur ----------

const MAX_FILES_PER_ORG = 300;

/**
 * Met à jour la liste des documents de la demande de vérification. La demande reste un brouillon tant que l'organisateur
 * ne l'a pas soumise (POST /org/premium/apply) : envoyer un document ne l'envoie jamais à l'administration.
 */
async function syncVerification(orgId: string, owner: UserRow, q: Q) {
  const files = await all<{ id: string; doc_type: string; name: string; created_at: Date }>(
    `select id, doc_type, name, created_at from files where organizer_id = $1 and kind = 'verification' order by created_at`, [orgId], q);
  const o = (await docs<Organizer>(`select data from organizers where id = $1`, [orgId], q))[0];
  await patchRequest(
    orgId,
    { docs: files.map((f) => ({ type: f.doc_type as VerificationRequest['docs'][number]['type'], file: f.name, fileId: f.id, uploadedAt: new Date(f.created_at).toISOString() })) },
    { name: o?.name ?? orgId, owner: (owner.data.name as string) ?? owner.email, email: owner.email, city: o?.city ?? '' },
    q,
  );
}

const uploadFile: Handler = async (c) => {
  const kind = str(c.body.kind, 20) as FileKind;
  if (!['event_cover', 'org_logo', 'verification', 'avatar'].includes(kind)) fail(422, 'Type de fichier invalide');
  // Photo de profil : réservée à la personne connectée, sans organisation ; les autres types dépendent de l'organisation
  const orgId = kind === 'avatar' ? '' : org(c, kind === 'event_cover' ? 'events' : 'settings');
  if (kind === 'avatar') await rateLimit(`avatar:${auth(c).id}`, 12, 60);
  const docType = str(c.body.docType, 20);
  if (kind === 'verification' && !(DOC_TYPES as readonly string[]).includes(docType)) fail(422, 'Type de document invalide');
  const b64 = typeof c.body.data === 'string' ? c.body.data : '';
  if (!b64 || b64.length > 4.4 * 1024 * 1024) fail(413, 'Fichier trop lourd');
  const data = Buffer.from(b64, 'base64');
  const checked = checkFile(kind, data);
  if ('error' in checked) fail(422, checked.error);
  const mime = (checked as { mime: string }).mime;
  if (kind !== 'verification' && kind !== 'avatar') {
    const n = Number((await one<{ n: string }>(`select count(*) as n from files where organizer_id = $1 and kind <> 'verification'`, [orgId]))?.n ?? 0);
    if (n >= MAX_FILES_PER_ORG) fail(429, 'Limite de fichiers atteinte pour cette organisation');
  }
  const id = newId('f');
  const u = c.user!;
  await tx(async (q) => {
    // Une seule photo par personne (index unique) : l'ancienne est supprimée avant d'insérer la nouvelle (fichier supprimé, pas masqué)
    if (kind === 'avatar') await q.query(`delete from files where user_id = $1 and kind = 'avatar'`, [u.id]);
    await q.query(
      `insert into files (id, organizer_id, user_id, kind, doc_type, visibility, mime, name, size, data) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, orgId || null, u.id, kind, kind === 'verification' ? docType : null, kind === 'verification' ? 'private' : 'public', mime, safeName(c.body.name), data.length, data]);
    if (kind === 'avatar') {
      await q.query(`update users set data = data || $2::jsonb where id = $1`, [u.id, JSON.stringify({ avatarUrl: `/api/files/${id}` })]);
    }
    if (kind === 'verification') {
      // Un seul document par type : le nouveau remplace l'ancien
      await q.query(`delete from files where organizer_id = $1 and kind = 'verification' and doc_type = $2 and id <> $3`, [orgId, docType, id]);
      await syncVerification(orgId, u, q);
    }
  });
  return { id, url: `/api/files/${id}`, mime, size: data.length };
};

const readFile: Handler = async (c) => {
  const f = await one<{ organizer_id: string; visibility: string; mime: string; name: string; data: Buffer; kind: string }>(
    `select organizer_id, visibility, mime, name, data, kind from files where id = $1`, [c.params.id]);
  if (!f) fail(404, 'Fichier introuvable');
  if (f!.visibility === 'public') return new Binary(f!.mime, f!.data, 'public, max-age=31536000, immutable', f!.name);
  // Document privé : l'administration, ou l'équipe de l'organisation qui l'a envoyé. Même réponse si le fichier n'existe pas.
  const u = auth(c);
  const allowed = u.role === 'admin' || (u.organizer_id === f!.organizer_id && effectivePerms(u).includes('settings'));
  if (!allowed) fail(404, 'Fichier introuvable');
  // Chaque consultation d'un document d'identité par l'administration est enregistrée (date, heure, administrateur)
  if (u.role === 'admin' && f!.kind === 'verification')
    await db().query(`insert into document_access_log (id, file_id, organizer_id, admin_id, admin_name) values ($1,$2,$3,$4,$5)`,
      [newId('da'), c.params.id, f!.organizer_id, u.id, (u.data.name as string) ?? u.email]);
  return new Binary(f!.mime, f!.data, 'private, no-store', f!.name);
};

const orgVerification: Handler = async (c) => {
  const orgId = org(c, 'settings');
  const o = (await docs<Organizer>(`select data from organizers where id = $1`, [orgId]))[0];
  const files = await all<{ doc_type: string; name: string; created_at: Date }>(
    `select doc_type, name, created_at from files where organizer_id = $1 and kind = 'verification'`, [orgId]);
  const r = await one<{ status: VerificationRequest['status']; data: VerificationRequest }>(`select status, data from verification_requests where organizer_id = $1 limit 1`, [orgId]);
  return {
    verified: !!o?.verified,
    status: r?.status ?? 'none',
    note: r?.data.note ?? null,
    docs: files.map((f) => ({ type: f.doc_type, name: f.name, uploadedAt: new Date(f.created_at).toISOString() })),
  };
};

// Promos, équipe, campagnes, ambassadeurs : listes simples rattachées à l'organisation
const listPromos: Handler = async (c) => docs<PromoCode>(`select data from promo_codes where organizer_id = $1 order by data->>'expiresAt' desc`, [org(c, 'promos')]);
const savePromo: Handler = async (c) => {
  const orgId = org(c, 'promos');
  const p = c.body as unknown as PromoCode;
  const code = str(p.code, 30).toUpperCase();
  if (!/^[A-Z0-9_-]{3,30}$/.test(code)) fail(422, 'Code invalide');
  // Options avancées (avantage « outils marketing ») : nettoyées, et refusées sans l'avantage
  const adv = {
    minQty: Number(p.minQty) >= 2 ? Math.min(100, Math.floor(Number(p.minQty))) : undefined,
    perEmailLimit: Number(p.perEmailLimit) >= 1 ? Math.min(100, Math.floor(Number(p.perEmailLimit))) : undefined,
    startsAt: typeof p.startsAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(p.startsAt) ? p.startsAt.slice(0, 16) : undefined,
    ticketTypeId: typeof p.ticketTypeId === 'string' && p.ticketTypeId ? str(p.ticketTypeId, 40) : undefined,
  };
  const before = (await docs<PromoCode>(`select data from promo_codes where id = $1`, [p.id]))[0];
  const changed = (k: keyof typeof adv) => adv[k] !== before?.[k];
  if ((Object.keys(adv) as (keyof typeof adv)[]).some((k) => adv[k] !== undefined && changed(k)) && !(await benefitsFor(orgId)).includes('marketing'))
    fail(403, 'Les codes promo avancés sont réservés aux organisateurs vérifiés');
  const clash = await one<{ id: string; organizer_id: string }>(`select id, organizer_id from promo_codes where upper(code) = $1`, [code]);
  if (clash && clash.id !== p.id) fail(409, 'Ce code existe déjà');
  const own = await one<{ organizer_id: string }>(`select organizer_id from promo_codes where id = $1`, [p.id]);
  if (own && own.organizer_id !== orgId) fail(403, 'Code d’un autre organisateur');
  // L'identifiant du document est celui de la ligne (un identifiant vide dans les données empêcherait de compter les utilisations)
  const pid = p.id || newId('pc');
  await upsert('promo_codes', { id: pid, organizer_id: orgId, code, data: { ...p, id: pid, code, ...adv } });
  return null;
};

/** Liste de permissions personnalisées reçue : seules les permissions connues, et jamais « équipe ». */
const cleanPerms = (v: unknown): string[] | null =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && (MEMBER_PERMS as readonly string[]).includes(x)))] : null;
const needTeamPerk = async (orgId: string) => {
  if (!(await benefitsFor(orgId)).includes('team')) fail(403, 'Les rôles avancés et les permissions personnalisées sont réservés aux organisateurs vérifiés');
};

const listTeam: Handler = async (c) => docs<TeamMember>(`select data from team_members where organizer_id = $1`, [org(c, 'team')]);
const inviteMember: Handler = async (c) => {
  const orgId = org(c, 'team');
  const email = str(c.body.email, 160).toLowerCase();
  const role = str(c.body.role, 20) as TeamRole;
  if (!isEmail(email) || !teamPerms[role]) fail(422, 'Invitation invalide');
  const perms = c.body.perms === undefined ? null : cleanPerms(c.body.perms);
  if (role === 'manager' || role === 'lead' || perms) await needTeamPerk(orgId);
  if (await one(`select 1 from team_members where organizer_id = $1 and lower(email) = $2`, [orgId, email])) fail(409, 'Déjà membre');
  const existing = await one<UserRow>(`select * from users where email = $1`, [email]);
  const m: TeamMember = { id: newId('m'), name: str(c.body.name, 80) || email, email, role, status: existing ? 'active' : 'invited', ...(perms ? { perms } : {}) };
  await upsert('team_members', { id: m.id, organizer_id: orgId, email, data: m });
  // Un compte existant rejoint l'équipe tout de suite
  if (existing && existing.role === 'participant')
    await db().query(`update users set role = 'organizer', team_role = $2, organizer_id = $3, team_perms = $4::jsonb where id = $1`, [existing.id, role, orgId, perms ? JSON.stringify(perms) : null]);
  await act(c, orgId, 'Membre invité', `${email} (${role})`);
  return m;
};
const updateMember: Handler = async (c) => {
  const orgId = org(c, 'team');
  const role = c.body.role as TeamRole | undefined;
  const m = await one<{ email: string; data: TeamMember }>(`select email, data from team_members where id = $1 and organizer_id = $2`, [c.params.id, orgId]);
  if (!m) fail(404, 'Membre introuvable');
  const hasPerms = c.body.perms !== undefined;
  const perms = c.body.perms === null ? null : cleanPerms(c.body.perms);
  // Garder un rôle avancé ou personnaliser les permissions demande l'avantage ; revenir aux rôles de base reste toujours possible
  if ((role === 'manager' || role === 'lead') && role !== m!.data.role) await needTeamPerk(orgId);
  if (hasPerms && perms) await needTeamPerk(orgId);
  if (role && teamPerms[role]) {
    await db().query(`update team_members set data = data || $2::jsonb where id = $1`, [c.params.id, JSON.stringify({ role })]);
    await db().query(`update users set team_role = $2 where email = $1 and organizer_id = $3 and role = 'organizer'`, [m!.email, role, orgId]);
    await act(c, orgId, 'Rôle modifié', `${m!.email} → ${role}`);
  }
  if (hasPerms) {
    // Liste vide ou null : retour aux permissions du rôle
    const value = perms && perms.length ? perms : null;
    await db().query(`update team_members set data = case when $2::jsonb is null then data - 'perms' else data || jsonb_build_object('perms', $2::jsonb) end where id = $1`, [c.params.id, value ? JSON.stringify(value) : null]);
    await db().query(`update users set team_perms = $2::jsonb where email = $1 and organizer_id = $3 and role = 'organizer'`, [m!.email, value ? JSON.stringify(value) : null, orgId]);
    await act(c, orgId, 'Permissions modifiées', `${m!.email}: ${value ? value.join(', ') : 'celles du rôle'}`);
  }
  return null;
};
const removeMember: Handler = async (c) => {
  const orgId = org(c, 'team');
  const m = await one<{ email: string }>(`select email from team_members where id = $1 and organizer_id = $2`, [c.params.id, orgId]);
  if (!m) return null;
  if (m.email === c.user!.email) fail(409, 'Vous ne pouvez pas vous retirer vous-même');
  await db().query(`delete from team_members where id = $1`, [c.params.id]);
  await db().query(`update users set role = 'participant', team_role = null, team_perms = null, organizer_id = null where email = $1 and organizer_id = $2 and role = 'organizer'`, [m.email, orgId]);
  await act(c, orgId, 'Membre retiré', m.email);
  return null;
};

const listRefunds: Handler = async (c) => docs<RefundRequest>(`select data from refunds where organizer_id = $1 order by created_at desc`, [org(c, 'refunds')]);
const decideRefund: Handler = async (c) => {
  const orgId = org(c, 'refunds');
  const status = str(c.body.status, 20) as RefundRequest['status'];
  if (status !== 'approved' && status !== 'declined') fail(422, 'Décision invalide');
  let decided: { orderId: string; title: string } | null = null;
  await tx(async (q) => {
    const r = await one<{ order_id: string; data: RefundRequest }>(`select order_id, data from refunds where id = $1 and organizer_id = $2 for update`, [c.params.id, orgId], q);
    if (!r) fail(404, 'Demande introuvable');
    if (r!.data.status !== 'pending') fail(409, 'Demande déjà traitée');
    await q.query(`update refunds set status = $2, data = data || $3::jsonb where id = $1`, [c.params.id, status, JSON.stringify({ status })]);
    const order = { status: status === 'approved' ? 'refunded' : 'paid' };
    await q.query(`update orders set status = $2, data = jsonb_set(data || $3::jsonb, '{refundRequest,status}', to_jsonb($4::text)) where id = $1`,
      [r!.order_id, order.status, JSON.stringify(order), status]);
    // Billets remboursés : leurs codes ne passent plus au contrôle et les places sont libérées
    if (status === 'approved')
      await q.query(`update tickets set status = 'refunded', seat = null, data = data || '{"status":"refunded"}'::jsonb where order_id = $1 and status in ('valid','resale')`, [r!.order_id]);
    decided = { orderId: r!.order_id, title: r!.data.eventTitle };
  });
  await act(c, orgId, status === 'approved' ? 'Remboursement accepté' : 'Remboursement refusé', c.params.id);
  if (decided) await tellBuyer((decided as { orderId: string }).orderId, { title: status === 'approved' ? 'Remboursement accepté' : 'Remboursement refusé', body: (decided as { title: string }).title, url: '/compte/remboursements', channel: 'tickets' });
  return null;
};

async function balanceOf(orgId: string) {
  const evs = await docs<EventItem>(`select data from events where organizer_id = $1`, [orgId]);
  const fees = await feeSettings();
  const rate = fees.percent;
  const refunds = await docs<RefundRequest>(`select data from refunds where organizer_id = $1 and status = 'approved'`, [orgId]);
  const payouts = await docs<Payout>(`select data from payouts where organizer_id = $1`, [orgId]);
  const by = (cur: Currency) => {
    const gross = evs.filter((e) => e.currency === cur).reduce((a, e) => a + e.tickets.reduce((x, t) => x + t.sold * t.price, 0), 0);
    const refunded = refunds.filter((r) => r.currency === cur).reduce((a, r) => a + r.amount, 0);
    const paid = payouts.filter((p) => p.currency === cur && !['scheduled', 'rejected'].includes(p.status)).reduce((a, p) => a + p.amount, 0);
    // Part de la commission déduite de l'organisateur (l'autre part est payée en plus par l'acheteur)
    const f = Math.round(gross * (rate / 100) * ((100 - fees.buyerShare) / 100) * 100) / 100;
    return { gross, fees: f, rate, refunded, paid, balance: Math.max(0, gross - f - refunded - paid) };
  };
  return { HTG: by('HTG'), USD: by('USD'), buyerShare: fees.buyerShare };
}

/** Messages affichés quand un versement n'est pas (encore) possible. */
const payoutWhy: Record<Exclude<PayoutReason, 'ok'>, string> = {
  status: 'Seuls les événements publiés ou terminés peuvent être versés.',
  window: 'L’argent sera versable quand le délai de remboursement sera terminé.',
  threshold: `Il faut ${PAYOUT_MIN_SOLD} % de billets payants vendus, ou attendre ${PAYOUT_LAST_DAYS} jours avant l’événement.`,
};

/**
 * Versements par événement : pour chaque événement de l'organisation, l'argent versable maintenant (ventes − part de commission
 * de l'organisateur − remboursements − versements déjà demandés ou faits), seulement si le délai de remboursement est terminé
 * et si 40 % des billets payants sont vendus (ou si l'événement a lieu dans 5 jours ou moins).
 */
async function payableEvents(orgId: string, q: Q = db()) {
  const evs = (await docs<EventItem>(`select data from events where organizer_id = $1 order by data->>'start'`, [orgId], q)).filter((e) => e.status !== 'draft');
  const fees = await feeSettings();
  const days = await defaultRefundDays();
  const now = Date.now();
  const refunds = await all<{ event_id: string; amount: string }>(
    `select o.event_id, (r.data->>'amount')::numeric as amount from refunds r join orders o on o.id = r.order_id where r.organizer_id = $1 and r.status = 'approved'`, [orgId], q);
  const paid = await all<{ event_id: string; amount: string }>(
    `select data->>'eventId' as event_id, (data->>'amount')::numeric as amount from payouts where organizer_id = $1 and data->>'eventId' is not null and status not in ('scheduled','rejected')`, [orgId], q);
  return evs.map((e) => {
    const gross = e.tickets.reduce((a, t) => a + t.sold * t.price, 0);
    const fee = Math.round(gross * (fees.percent / 100) * ((100 - fees.buyerShare) / 100) * 100) / 100;
    const refunded = refunds.filter((r) => r.event_id === e.id).reduce((a, r) => a + Number(r.amount), 0);
    const already = paid.filter((p) => p.event_id === e.id).reduce((a, p) => a + Number(p.amount), 0);
    const net = Math.max(0, Math.round((gross - fee - refunded - already) * 100) / 100);
    const st = payoutState(e, now, days);
    return {
      eventId: e.id, title: e.title, currency: e.currency, start: e.start, status: e.status, refundDays: refundDaysOf(e, days),
      gross, fee, refunded, paid: already, net, percentSold: st.percentSold, eligible: st.eligible, reason: st.reason,
      availableAt: st.availableAt && Number.isFinite(st.availableAt) ? new Date(st.availableAt).toISOString() : null,
      payable: st.eligible ? net : 0,
    };
  });
}

const listPayouts: Handler = async (c) => docs<Payout>(`select data from payouts where organizer_id = $1 order by created_at desc`, [org(c, 'payouts')]);
const balance: Handler = async (c) => balanceOf(org(c, 'payouts'));
const payoutEvents: Handler = async (c) => payableEvents(org(c, 'payouts'));
/** Destination d'un versement : MonCash et NatCash = numéro + nom complet ; PayPal = email PayPal. */
function checkDestination(method: Payout['method'], raw: unknown): Payout['destination'] {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (method === 'paypal') {
    const email = str(d.email, 160).toLowerCase();
    if (!isEmail(email)) fail(422, 'Indiquez votre adresse email PayPal');
    return { email };
  }
  const name = str(d.name, 80).replace(/\s+/g, ' ');
  const phone = str(d.phone, 30);
  if (name.split(' ').filter((w) => w.length >= 2).length < 2) fail(422, 'Indiquez le nom complet du titulaire du compte (prénom et nom)');
  if (phone.replace(/\D/g, '').length < 8 || !/^[+\d][\d\s().-]*$/.test(phone)) fail(422, `Indiquez le numéro ${method === 'moncash' ? 'MonCash' : 'NatCash'}`);
  return { name, phone };
}

/**
 * Sécurité d'un versement : trois niveaux, tous vérifiés ici (jamais par l'écran seul).
 * 1. Identité confirmée récemment (session confirmée depuis peu : Google, passkey ou code de récupération).
 * 2. Empreinte digitale : signature passkey fraîche pour ce versement (le téléphone exige empreinte, visage ou code de l'appareil).
 * 3. Réponses aux questions de sécurité du compte.
 */
const payoutChallenge: Handler = async (c) => {
  const orgId = org(c, 'payouts');
  const u = c.user!;
  const passkeys = Number((await one<{ n: string }>(`select count(*) as n from webauthn_credentials where user_id = $1`, [u.id]))?.n ?? 0);
  const questions = await getQuestions(u.id);
  void orgId;
  return {
    recent: isRecent(c.session),
    hasPasskey: passkeys > 0,
    questions: questions.map((q) => ({ position: q.position, question: q.question })),
    passkey: passkeys > 0 ? await passkeyLoginOptions('login') : null,
  };
};

async function checkPayoutSecurity(c: Ctx) {
  const u = c.user!;
  if (c.ip) await rateLimit(`payout-sec:${u.id}`, 10, 60);
  // 1. Identité confirmée récemment
  if (!isRecent(c.session)) fail(403, 'Confirmez votre identité (niveau 1 sur 3) pour demander un versement.', 'reauth_required');
  // 2. Empreinte digitale (passkey)
  const pk = c.body.passkey as { challengeId?: unknown; response?: unknown } | undefined;
  if (!(await one(`select 1 from webauthn_credentials where user_id = $1`, [u.id]))) fail(403, 'Ajoutez une passkey (empreinte digitale) dans Sécurité avant de demander un versement.', 'passkey_setup_required');
  const v = pk && typeof pk.challengeId === 'string' && pk.response ? await verifyPasskeyLogin(pk.challengeId, pk.response as AuthenticationResponseJSON).catch(() => null) : null;
  if (!v || v.userId !== u.id) {
    await logSecurity(u.id, 'payout_denied', { level: 2 }, c.ip);
    fail(403, 'Empreinte digitale non confirmée (niveau 2 sur 3).', 'passkey_required');
  }
  // 3. Questions de sécurité
  if (!(await getQuestions(u.id)).length) fail(403, 'Définissez vos questions de sécurité dans Sécurité avant de demander un versement.', 'questions_setup_required');
  if (!(await verifyAnswers(u.id, c.body.answers))) {
    await logSecurity(u.id, 'payout_denied', { level: 3 }, c.ip);
    fail(403, 'Réponses aux questions de sécurité incorrectes (niveau 3 sur 3).', 'answers_invalid');
  }
}

const requestPayout: Handler = async (c) => {
  const orgId = org(c, 'payouts');
  requireVerified(c.user!);
  const eventId = str(c.body.eventId, 60);
  if (!eventId) fail(422, 'Choisissez l’événement à verser.', 'event_required');
  const amount = num(c.body.amount);
  const method = c.body.method as Payout['method'];
  if (!['moncash', 'natcash', 'paypal'].includes(method)) fail(422, 'Demande invalide');
  const destination = checkDestination(method, c.body.destination);
  // Contrôles de l'événement avant les vérifications de sécurité (le défi de l'empreinte ne se consomme que si la demande est valable)
  const check = async (q?: Q) => {
    const row = (await payableEvents(orgId, q)).find((x) => x.eventId === eventId);
    if (!row) fail(404, 'Événement introuvable', 'event_unknown');
    if (!row!.eligible) fail(409, payoutWhy[row!.reason as Exclude<PayoutReason, 'ok'>], 'payout_not_available');
    if (!(amount > 0) || amount > row!.payable) fail(422, 'Le montant dépasse l’argent versable de cet événement', 'amount_too_high');
    return row!;
  };
  await check();
  await checkPayoutSecurity(c);
  // « Prioritaire » : traitée en premier par l'administration (avantage « finance »), mais toujours validée par elle
  const priority = c.body.priority === true;
  if (priority && !(await benefitsFor(orgId)).includes('finance')) fail(403, 'Les retraits prioritaires sont réservés aux organisateurs vérifiés');
  // Verrou par événement : deux demandes simultanées ne peuvent pas dépasser l'argent versable
  const p = await tx(async (q) => {
    await q.query(`select pg_advisory_xact_lock(hashtext($1))`, [`payout:${eventId}`]);
    const row = await check(q);
    const next: Payout = { id: newId('py'), organizerId: orgId, eventId, eventTitle: row.title, amount, currency: row.currency as Currency, method, destination, status: 'requested', date: new Date().toISOString().slice(0, 10), reference: `VRS-${Date.now().toString(36).toUpperCase()}`, ...(priority ? { priority: true } : {}) };
    await upsert('payouts', { id: next.id, organizer_id: orgId, status: next.status, created_at: new Date().toISOString(), data: next }, q);
    return next;
  });
  await logSecurity(c.user!.id, 'payout_requested', { payout: p.id, event: eventId, amount, currency: p.currency, method }, c.ip);
  await tellAdmins({ title: 'Demande de versement', body: `${p.eventTitle} · ${amount} ${p.currency} · ${method}`, url: '/admin/versements', channel: 'sales' });
  await notifySecurity(c.user!.id, 'Demande de versement', [`Une demande de versement de ${amount} ${p.currency} (${p.eventTitle}) vers ${method} vient d’être faite depuis votre compte.`, 'Si ce n’est pas vous, changez immédiatement vos accès et contactez-nous.']);
  return p;
};

const listCampaigns: Handler = async (c) => docs<Campaign>(`select data from campaigns where organizer_id = $1 order by data->>'date' desc`, [org(c, 'marketing')]);
const saveCampaign: Handler = async (c) => {
  const orgId = org(c, 'marketing');
  const k = c.body as unknown as Campaign;
  const own = await one<{ organizer_id: string }>(`select organizer_id from campaigns where id = $1`, [k.id]);
  if (own && own.organizer_id !== orgId) fail(403, 'Campagne d’un autre organisateur');
  const next = { ...k, id: k.id || newId('cp') };
  await upsert('campaigns', { id: next.id, organizer_id: orgId, data: next });
  return next;
};

const listAmbassadors: Handler = async (c) => docs<Ambassador>(`select data from ambassadors where organizer_id = $1`, [org(c, 'marketing')]);
const saveAmbassador: Handler = async (c) => {
  const orgId = org(c, 'marketing');
  const a = c.body as unknown as Ambassador;
  const code = str(a.code, 30).toUpperCase();
  const clash = await one<{ id: string }>(`select id from ambassadors where code = $1`, [code]);
  if (clash && clash.id !== a.id) fail(409, 'Code déjà utilisé');
  const own = await one<{ organizer_id: string }>(`select organizer_id from ambassadors where id = $1`, [a.id]);
  if (own && own.organizer_id !== orgId) fail(403, 'Ambassadeur d’un autre organisateur');
  await upsert('ambassadors', { id: a.id || newId('am'), organizer_id: orgId, code, data: { ...a, code } });
  return null;
};

// ---------- Administration ----------


/** Valeurs insérées dans les documents légaux (adresse, email, délais…), réglées par l'administrateur. */
const SITE_FIELDS = ['address', 'email', 'sendChannel', 'resalePercent', 'payments', 'retention', 'replyDays', 'refundDelay', 'postponeDays', 'organizerRefundDays', 'errorHours', 'supportDays'] as const;
async function siteInfo(q: Q = db()): Promise<Record<string, string>> {
  const r = await one<{ value: Record<string, string> }>(`select value from settings where key = 'site'`, [], q);
  return Object.fromEntries(Object.entries(r?.value ?? {}).filter(([k, v]) => (SITE_FIELDS as readonly string[]).includes(k) && typeof v === 'string'));
}
const LEGAL_DOCS = ['terms', 'privacy', 'refund'];

/** Textes juridiques modifiés par l'administrateur (public). Ce qui n'a pas été modifié garde le texte d'origine du site. */
/** Pays et ville de la connexion (fournis par l'hébergeur), pour proposer d'abord les événements proches. Rien n'est enregistré. */
const getGeo: Handler = async (c) => ({
  country: /^[A-Z]{2}$/.test(c.geo?.country ?? '') ? c.geo!.country! : null,
  city: c.geo?.city ?? null,
});

/**
 * Nouvelle version de l'application Android : prévient tous les appareils où elle est installée. Appelé par le workflow de
 * l'application une fois l'APK en ligne (mot de passe partagé : APP_ANNOUNCE_SECRET). Une version n'est annoncée qu'une fois.
 */
const announceApp: Handler = async (c) => {
  const secret = process.env.APP_ANNOUNCE_SECRET;
  if (!secret || !sameKey(c.authorization?.replace(/^Bearer\s+/i, ''), secret)) fail(401, 'Non autorisé');
  const code = Math.floor(num(c.body.versionCode));
  const name = str(c.body.versionName, 20);
  if (!(code > 0) || !name) fail(422, 'Version invalide');
  if (!(await claimOnce(`app-update:${code}`))) return { sent: 0, note: 'déjà annoncée' };
  const sent = await notifyAllDevices({
    title: 'Mise à jour disponible',
    body: `EVENT509 ${name} est disponible. Touchez pour l’installer.`,
    url: '/telecharger',
    channel: 'updates',
  });
  return { sent };
};

const getLegal: Handler = async () => {
  const r = await one<{ value: Record<string, Record<string, string>> }>(`select value from settings where key = 'legal'`);
  return r?.value ?? {};
};

/** Modifie (ou rétablit, avec text = null) un document légal dans une langue. Réservé à l'administrateur. */
const saveLegal: Handler = async (c) => {
  admin(c);
  const doc = str(c.body.doc, 20);
  const lang = str(c.body.lang, 4);
  if (!LEGAL_DOCS.includes(doc) || (lang !== 'fr' && lang !== 'en' && lang !== 'es')) fail(422, 'Document ou langue invalide');
  const cur = (await one<{ value: Record<string, Record<string, string>> }>(`select value from settings where key = 'legal'`))?.value ?? {};
  const next = { ...cur, [doc]: { ...(cur[doc] ?? {}) } };
  if (c.body.text === null) delete next[doc]![lang];
  else {
    const text = typeof c.body.text === 'string' ? c.body.text.replace(/\r\n/g, '\n').trim() : '';
    if (text.length < 20 || text.length > 60_000) fail(422, 'Le texte doit faire entre 20 et 60 000 caractères');
    next[doc]![lang] = text;
  }
  if (!Object.keys(next[doc]!).length) delete next[doc];
  await upsert('settings', { key: 'legal', value: next });
  await audit(c, c.body.text === null ? 'Texte légal rétabli' : 'Texte légal modifié', `${doc} (${lang})`);
  return next;
};

/** Valeurs insérées dans les documents légaux. Réservé à l'administrateur. */
const saveSite: Handler = async (c) => {
  admin(c);
  const next: Record<string, string> = {};
  for (const k of SITE_FIELDS) {
    const v = c.body[k];
    if (v === undefined) continue;
    const s = typeof v === 'string' ? v.trim() : '';
    if (typeof v !== 'string' || s.length > 160) fail(422, 'Valeur invalide');
    if (k === 'email' && s && !isEmail(s)) fail(422, 'Adresse email invalide');
    next[k] = s;
  }
  const merged = { ...(await siteInfo()), ...next };
  await upsert('settings', { key: 'site', value: merged });
  await audit(c, 'Réglages des documents légaux modifiés', Object.keys(next).join(', '));
  return merged;
};

const saveFees: Handler = async (c) => {
  admin(c);
  const b = c.body as Partial<FeeSettings>;
  const next: FeeSettings = {
    percent: Math.min(50, Math.max(0, num(b.percent))), fixedHTG: Math.max(0, num(b.fixedHTG)),
    buyerShare: Math.min(100, Math.max(0, b.buyerShare === undefined ? 50 : num(b.buyerShare))), freeNoFee: b.freeNoFee !== false,
  };
  if (!Number.isFinite(next.percent) || !Number.isFinite(next.fixedHTG) || !Number.isFinite(next.buyerShare)) fail(422, 'Valeurs invalides');
  await upsert('settings', { key: 'fees', value: next });
  await audit(c, 'Commission par défaut modifiée', `${next.percent} % + ${next.fixedHTG} HTG, ${next.buyerShare} % payés par l’acheteur`);
  return next;
};
const listAudit: Handler = async (c) => {
  admin(c);
  return docs<AuditEntry>(`select data from audit_log order by at desc limit 500`);
};

const toHTG = (amount: number, cur: Currency) => (cur === 'USD' ? amount * USD_TO_HTG : amount);

const platformStats: Handler = async (c) => {
  admin(c);
  const now = new Date();
  const orders = await docs<Order>(`select data from orders where status <> 'pending' order by created_at desc`);
  const evs = await docs<EventItem>(`select data from events`);
  const evById = new Map(evs.map((e) => [e.id, e]));
  const users = await all<{ created_at: Date }>(`select created_at from users`);
  const paid = orders.filter((o) => o.status === 'paid');
  const refunded = orders.filter((o) => o.status === 'refunded' || o.status === 'partially_refunded');
  const qty = (o: Order) => o.items.reduce((a, i) => a + i.qty, 0);
  const monthKey = (iso: string) => iso.slice(0, 7);
  const months = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - (5 - i), 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  const monthly = months.map((m) => {
    const inM = orders.filter((o) => monthKey(o.createdAt) === m);
    const sales = inM.filter((o) => o.status === 'paid').reduce((a, o) => a + toHTG(o.subtotal - o.discount, o.currency), 0);
    const refunds = inM.filter((o) => o.status !== 'paid' && o.status !== 'pending').reduce((a, o) => a + toHTG(o.subtotal - o.discount, o.currency), 0);
    const fees = inM.filter((o) => o.status === 'paid').reduce((a, o) => a + toHTG(o.fees, o.currency), 0);
    return { month: m, sales: Math.round(sales), refunds: Math.round(refunds), fees: Math.round(fees), tickets: inM.reduce((a, o) => a + qty(o), 0) };
  });
  const gmv = monthly.reduce((a, m) => a + m.sales, 0);
  const fees = monthly.reduce((a, m) => a + m.fees, 0);
  const refundTotal = monthly.reduce((a, m) => a + m.refunds, 0);
  const weekAgo = new Date(now.getTime() - 7 * 86400000).toISOString();
  const ticketsWeek = paid.filter((o) => o.createdAt >= weekAgo).reduce((a, o) => a + qty(o), 0);
  const refundRate = orders.length ? refunded.length / orders.length : 0;
  const count = async (sql: string) => Number((await one<{ n: string }>(sql))?.n ?? 0);
  const openDisputes = await count(`select count(*) as n from disputes where status <> 'resolved'`);
  const share = (keyOf: (o: Order) => string) => {
    const m = new Map<string, number>();
    for (const o of paid) m.set(keyOf(o), (m.get(keyOf(o)) ?? 0) + toHTG(o.subtotal, o.currency));
    const total = [...m.values()].reduce((a, b) => a + b, 0) || 1;
    return [...m.entries()].map(([label, v]) => ({ label, share: v / total })).sort((a, b) => b.share - a.share);
  };
  const verifiedOrganizers = await count(`select count(*) as n from organizers where (data->>'verified')::boolean`);
  const metrics = { gmv, tickets: ticketsWeek, organizers: verifiedOrganizers, users: users.length };
  const health = refundRate > 0.08 || openDisputes > 5 ? 'critical' : refundRate > 0.05 || openDisputes > 2 ? 'watch' : 'healthy';
  const targets = await docs<PlatformTarget>(`select data from platform_targets order by data->>'deadline'`);
  return {
    gmv, fees, refundTotal, refundRate, ticketsWeek, health,
    feesThisMonth: monthly[5]!.fees,
    users: users.length,
    newUsersMonth: users.filter((u) => new Date(u.created_at).toISOString().slice(0, 7) === months[5]).length,
    activeEvents: evs.filter((e) => e.status === 'published' && new Date(e.end) >= now).length,
    pendingEvents: evs.filter((e) => e.status === 'pending').length,
    openDisputes,
    openReports: await count(`select count(*) as n from reports where status = 'open'`),
    pendingVerifications: await count(`select count(*) as n from verification_requests where status = 'pending'`),
    pendingPayouts: await count(`select count(*) as n from payouts where status = 'requested'`),
    monthly,
    byCity: share((o) => evById.get(o.eventId)?.venue?.city ?? 'En ligne'),
    byMethod: share((o) => o.method),
    metrics,
    targets: targets.map((tg) => ({ ...tg, current: metrics[tg.metric] })),
    recent: orders.slice(0, 12),
  };
};

const saveTarget: Handler = async (c) => {
  admin(c);
  const tg = c.body as unknown as PlatformTarget;
  if (!str(tg.title) || !['gmv', 'tickets', 'organizers', 'users'].includes(tg.metric)) fail(422, 'Objectif invalide');
  const exists = await one(`select 1 from platform_targets where id = $1`, [tg.id]);
  const next = { ...tg, id: tg.id || newId('tg') };
  await upsert('platform_targets', { id: next.id, data: next });
  await audit(c, exists ? 'Objectif modifié' : 'Objectif créé', next.title);
  return null;
};
const removeTarget: Handler = async (c) => {
  admin(c);
  const r = await one<{ title: string }>(`delete from platform_targets where id = $1 returning data->>'title' as title`, [c.params.id]);
  if (r) await audit(c, 'Objectif supprimé', r.title);
  return null;
};

const adminOrders: Handler = async (c) => {
  admin(c);
  const q = (c.query.q ?? '').toLowerCase().trim();
  return docs<Order>(
    `select o.data from orders o left join events e on e.id = o.event_id
     where ($1 = '' or lower(o.id || ' ' || coalesce(o.data->>'buyerName','') || ' ' || coalesce(o.buyer_email,'')) like '%' || $1 || '%')
       and (($2 = '' and o.status <> 'pending') or o.status = $2) and ($3 = '' or o.data->>'method' = $3) and ($4 = '' or e.organizer_id = $4)
     order by o.created_at desc limit 1000`,
    [q, c.query.status ?? '', c.query.method ?? '', c.query.organizerId ?? '']);
};

const listUsers: Handler = async (c) => {
  admin(c);
  return (await all<UserRow>(`select * from users order by created_at desc`)).map(toAppUser);
};
const updateUser: Handler = async (c) => {
  const me_ = admin(c);
  const u = await one<UserRow>(`select * from users where id = $1`, [c.params.id]);
  if (!u) fail(404, 'Utilisateur introuvable');
  if (u!.id === me_.id) fail(409, 'Vous ne pouvez pas modifier votre propre compte ici');
  const name = (u!.data.name as string) ?? u!.email;
  if (c.body.status === 'active' || c.body.status === 'suspended') {
    await db().query(`update users set status = $2 where id = $1`, [u!.id, c.body.status]);
    await audit(c, c.body.status === 'suspended' ? 'Utilisateur suspendu' : 'Utilisateur réactivé', name);
  }
  const role = c.body.role as AppUser['role'];
  if (role && ['participant', 'organizer', 'admin'].includes(role)) {
    await db().query(`update users set role = $2, team_role = case when $2 = 'organizer' then coalesce(team_role, 'admin') else team_role end where id = $1`, [u!.id, role]);
    await audit(c, 'Rôle modifié', `${name} → ${role}`);
  }
  return null;
};
const userDetail: Handler = async (c) => {
  admin(c);
  const u = await one<UserRow>(`select * from users where id = $1`, [c.params.id]);
  if (!u) return null;
  const orders = await docs<Order>(`select data from orders where (user_id = $1 or lower(buyer_email) = $2) and status <> 'pending' order by created_at desc`, [u.id, u.email]);
  const organization = u.organizer_id ? (await docs<Organizer>(`select data from organizers where id = $1`, [u.organizer_id]))[0] ?? null : null;
  return {
    user: toAppUser(u), organization, orders,
    spent: orders.filter((o) => o.status === 'paid').reduce((a, o) => a + toHTG(o.total, o.currency), 0),
    events: u.organizer_id ? await docs<EventItem>(`select data from events where organizer_id = $1`, [u.organizer_id]) : [],
  };
};

/**
 * Une commande en attente est payée : les billets deviennent valables et sont envoyés (email + notification).
 * Sert au virement confirmé par l'admin et au paiement en ligne confirmé par la plateforme de paiement.
 * Renvoie null si la commande n'est pas (ou plus) en attente : l'appel est donc idempotent.
 */
async function settleOrder(orderId: string, by?: Ctx) {
  const out = await tx(async (q) => {
    const r = await one<{ access_key: string; data: Order }>(`select access_key, data from orders where id = $1 and status = 'pending' for update`, [orderId], q);
    if (!r) return null;
    // Les billets ne comptent comme vendus qu'au paiement : le quota se vérifie ici, une confirmation à la fois par événement
    await q.query(`select 1 from events where id = $1 for update`, [r.data.eventId]);
    const evNow = await eventById(r.data.eventId, q);
    const full = evNow?.tickets.filter((t) => t.sold + qtyOf(r.data, t.id) > t.quota).map((t) => t.name) ?? [];
    // Virement confirmé à la main : on refuse plutôt que de vendre plus que le quota (l'acheteur est à rembourser)
    if (full.length && by) fail(409, `Plus de place (« ${full.join(', ')} ») : ne confirmez pas ce paiement, remboursez l’acheteur`);
    await q.query(`update orders set status = 'paid', data = data || '{"status":"paid"}'::jsonb where id = $1`, [orderId]);
    await q.query(`update tickets set status = 'valid', data = data || '{"status":"valid"}'::jsonb where order_id = $1 and status = 'pending'`, [orderId]);
    // Paiement confirmé : les billets comptent maintenant comme vendus
    const ev = await eventById(r.data.eventId, q);
    if (ev) {
      const tickets = ev.tickets.map((t) => ({ ...t, sold: t.sold + qtyOf(r.data, t.id) }));
      await saveEventRow({ ...ev, tickets }, q);
      // Deux paiements simultanés pour les dernières places : l'administration est prévenue pour rembourser
      const over = tickets.filter((t) => t.sold > t.quota).map((t) => t.name);
      if (over.length) {
        const e: AuditEntry = { id: newId('al'), at: new Date().toISOString(), actor: 'Système', action: 'Survente à rembourser', target: `${r.data.id} — ${ev.title} (${over.join(', ')})` };
        await upsert('audit_log', { id: e.id, at: e.at, data: e }, q);
      }
    }
    if (by) await audit(by, 'Paiement confirmé', `${r.data.id} — ${r.data.buyerName}`, q);
    return { order: { ...r.data, status: 'paid' as const }, key: r.access_key, tickets: await docs<IssuedTicket>(`select data from tickets where order_id = $1 order by id`, [orderId], q), event: await eventById(r.data.eventId, q) };
  });
  if (!out) return null;
  const emailSent = out.event ? await sendTicketsEmail({ to: out.order.buyerEmail, name: out.order.buyerName, lang: 'fr', event: out.event, tickets: out.tickets, orderId: out.order.id, accessKey: out.key }) : false;
  if (out.event) {
    await safely(() => notifyEmails([out.order.buyerEmail], { title: 'Paiement confirmé', body: `Vos billets pour ${out.event!.title} sont prêts`, url: orderPath(out.order.id, out.key), channel: 'tickets' }));
    await notifyTeamSale(out.event, out.tickets.length);
    await emitSale(out.order, out.event, out.tickets.length);
  }
  return { emailSent };
}

/** Un virement bancaire est arrivé : la commande est payée, les billets deviennent valables et sont envoyés. */
const confirmOrderPayment: Handler = async (c) => {
  admin(c);
  const out = await settleOrder(c.params.id, c);
  if (!out) fail(404, 'Commande en attente introuvable');
  return out;
};

/** Supprime une commande jamais payée (paiement échoué ou abandonné) et libère ses places. */
async function dropOrder(orderId: string) {
  const o = (await docs<Order>(`select data from orders where id = $1`, [orderId]))[0];
  if (!o) return;
  await tx(async (q) => {
    const ev = await eventById(o.eventId, q);
    if (ev && ['paid', 'pending'].includes(o.status)) {
      const tickets = ev.tickets.map((t) => release(t, qtyOf(o, t.id), o.status));
      await saveEventRow({ ...ev, tickets }, q);
    }
    await q.query(`delete from credit_uses where order_id = $1`, [o.id]); // paiement abandonné : le crédit est rendu
    await purgeOrders(q, 'id = $1', [o.id]);
  });
  await safely(() => notifyWaitlist(o.eventId));
}

/** Interroge la plateforme de paiement pour une commande en ligne : confirmée, échouée ou toujours en attente. */
async function checkPayment(orderId: string): Promise<PayStatus> {
  if (!payConfigured()) return 'pending';
  let st: PayStatus;
  try {
    st = await verifyPayment(orderId);
  } catch (e) {
    console.error('[pay] vérification', e);
    securityLog('payment_verify_failed', { detail: { order: orderId } });
    return 'pending';
  }
  if (st === 'paid') await settleOrder(orderId);
  else if (st === 'failed') await dropOrder(orderId);
  return st;
}

/** Appelé par la page de retour et par la page de commande : état du paiement d'une commande. */
const verifyOrder: Handler = async (c) => {
  // Chaque vérification interroge la passerelle de paiement : 120 par heure et par connexion
  if (c.ip) await rateLimit(`verify:${c.ip}`, 120, 60);
  const r = await one<{ status: string; method: string | null }>(`select status, data->>'method' as method from orders where id = $1`, [c.params.id]);
  if (!r) fail(404, 'Commande introuvable');
  if (r!.status !== 'pending') return { status: r!.status === 'paid' ? 'paid' : r!.status };
  // Un virement n'a pas de paiement en ligne à vérifier
  if (!r!.method || !ONLINE_METHODS.includes(r!.method)) return { status: 'pending' };
  return { status: await checkPayment(c.params.id) };
};

/**
 * Notification de la plateforme de paiement (webhook). Son contenu n'est jamais cru sur parole : il sert seulement
 * à savoir quelle commande vérifier, et l'état est relu auprès de la plateforme (impossible à falsifier).
 */
const payWebhook: Handler = async (c) => {
  // Appel public : limité pour qu'il ne serve pas à déclencher en masse des appels vers la passerelle
  if (c.ip) await rateLimit(`paywh:${c.ip}`, 300, 60);
  const ref = str((c.body.transaction as { reference_id?: unknown } | undefined)?.reference_id, 60);
  if (ref.startsWith('sp_')) await checkPremiumPayment(ref);
  else if (ref.startsWith('bo_')) await checkBoostPayment(ref);
  else if (ref) await checkPayment(ref);
  return { ok: true };
};

const adminEvents: Handler = async (c) => {
  admin(c);
  return docs<EventItem>(`select data from events order by start_at desc`);
};
/** Brancher ou changer le direct d'un événement (lien Zoom, YouTube… ou régie) : l'organisateur pour les siens, l'administration pour tous. */
async function connectLive(c: Ctx, e: EventItem | null | undefined) {
  if (!e) fail(404, 'Événement introuvable');
  const regie = c.body.regie === true && regieAvailable();
  const url = regie ? '' : safeWebUrl(str(c.body.url, 500), { httpsOnly: true });
  if (!regie && !url) fail(422, 'Adresse de l’événement en ligne invalide (https://…)');
  if (e!.venue && e!.tickets.every((t) => t.access === 'venue')) fail(422, 'Ajoutez au moins un billet qui donne accès au direct en ligne');
  const platform = str(c.body.platform, 40) || 'Zoom';
  const next: EventItem = { ...e!, online: { platform, url: url!, ...(regie ? { regie: true } : {}) }, categories: e!.categories.includes('online') ? e!.categories : [...e!.categories, 'online'] };
  await saveEventRow(next);
  await audit(c, 'Direct configuré', `${next.title} — ${platform}`);
  return next;
}
const setEventOnline: Handler = async (c) => {
  admin(c);
  return connectLive(c, await eventById(c.params.id));
};
const setOrgEventOnline: Handler = async (c) => {
  const orgId = org(c, 'events');
  const e = await eventById(c.params.id);
  return connectLive(c, e && e.organizerId === orgId ? e : null);
};
const moderateEvent: Handler = async (c) => {
  admin(c);
  const e = await eventById(c.params.id);
  if (!e) return null;
  const status = str(c.body.status, 20) as EventItem['status'];
  const reason = str(c.body.reason, 300);
  await saveEventRow({ ...e, status });
  await audit(c, status === 'published' ? 'Événement approuvé' : status === 'rejected' ? 'Événement refusé' : 'Événement modifié', `${e.title}${reason ? ` — ${reason}` : ''}`);
  return null;
};

const listReports: Handler = async (c) => {
  admin(c);
  return docs<Report>(`select data from reports order by created_at desc`);
};
const setReportStatus: Handler = async (c) => {
  admin(c);
  const status = str(c.body.status, 20) as Report['status'];
  const r = await one<{ event_id: string }>(`update reports set status = $2, data = data || $3::jsonb where id = $1 returning event_id`, [c.params.id, status, JSON.stringify({ status })]);
  if (r) await audit(c, status === 'dismissed' ? 'Signalement classé' : 'Signalement traité', (await eventById(r.event_id))?.title ?? r.event_id);
  return null;
};

const listDisputes: Handler = async (c) => {
  admin(c);
  return docs<Dispute>(`select data from disputes order by created_at desc`);
};
const resolveDispute: Handler = async (c) => {
  admin(c);
  const status = str(c.body.status, 20) as Dispute['status'];
  const decision = c.body.decision as Dispute['decision'];
  const note = str(c.body.note, 2000);
  let resolvedOrder: string | null = null;
  await tx(async (q) => {
    const d = (await docs<Dispute>(`select data from disputes where id = $1 for update`, [c.params.id], q))[0];
    if (!d) return;
    if (status === 'resolved') resolvedOrder = d.orderId;
    d.status = status;
    if (note) d.note = note;
    if (status === 'resolved' && decision) {
      d.decision = decision;
      d.refunded = decision === 'refund_full' ? d.amount : decision === 'refund_half' ? Math.round(d.amount / 2) : 0;
      if (d.refunded > 0) {
        const r: RefundRequest = { id: newId('r'), orderId: d.orderId, buyer: d.opener, eventTitle: d.against, amount: d.refunded, currency: d.currency, reason: `Litige ${d.id}`, createdAt: new Date().toISOString(), status: 'approved' };
        const orgId = (await one<{ organizer_id: string }>(`select e.organizer_id from orders o join events e on e.id = o.event_id where o.id = $1`, [d.orderId], q))?.organizer_id ?? null;
        await upsert('refunds', { id: r.id, organizer_id: orgId, order_id: d.orderId, status: 'approved', created_at: r.createdAt, data: r }, q);
        const st = d.refunded >= d.amount ? 'refunded' : 'partially_refunded';
        await q.query(`update orders set status = $2, data = data || $3::jsonb where id = $1`, [d.orderId, st, JSON.stringify({ status: st })]);
      }
      d.messages.push({ from: 'admin', author: 'Équipe Event509', body: note, at: new Date().toISOString() });
    }
    await q.query(`update disputes set status = $2, data = $3 where id = $1`, [d.id, d.status, JSON.stringify(d)]);
    await audit(c, status === 'resolved' ? 'Litige résolu' : 'Litige passé en enquête', d.orderId, q);
  });
  if (resolvedOrder) {
    const oid = resolvedOrder as string;
    await tellBuyer(oid, { title: 'Litige résolu', body: 'Notre équipe a rendu sa décision.', url: '/compte/remboursements', channel: 'updates' });
    await safely(async () => { const p = await orderParties(oid); await tellOrg(p?.organizer_id, { title: 'Litige résolu', body: p?.title ?? 'Un litige est résolu.', url: '/organisateur/remboursements', channel: 'updates' }); });
  }
  return null;
};
const disputeMessage: Handler = async (c) => {
  admin(c);
  const body = str(c.body.body, 2000);
  if (!body) fail(422, 'Message vide');
  const msg = { from: 'admin', author: 'Équipe Event509', body, at: new Date().toISOString() };
  await db().query(`update disputes set data = jsonb_set(data, '{messages}', (data->'messages') || $2::jsonb) where id = $1`, [c.params.id, JSON.stringify([msg])]);
  return null;
};

const adminPayouts: Handler = async (c) => {
  admin(c);
  return docs<Payout>(`select data from payouts order by (coalesce(data->>'priority', '') = 'true' and status = 'requested') desc, created_at desc`);
};
const setPayoutStatus: Handler = async (c) => {
  admin(c);
  const status = str(c.body.status, 20) as Payout['status'];
  if (!['processing', 'paid', 'rejected', 'scheduled'].includes(status)) fail(422, 'Statut invalide');
  const p = await one<{ data: Payout }>(`update payouts set status = $2, data = data || $3::jsonb where id = $1 returning data`, [c.params.id, status, JSON.stringify({ status })]);
  if (p) {
    const titles: Record<string, string> = { paid: 'Versement envoyé', processing: 'Versement approuvé', rejected: 'Versement refusé', scheduled: 'Versement programmé' };
    await tellOrg(p.data.organizerId, { title: titles[status] ?? 'Versement', body: `${p.data.amount} ${p.data.currency} · ${p.data.method}`, url: '/organisateur/versements', channel: 'sales' });
  }
  if (p) await audit(c, status === 'paid' ? 'Versement payé' : status === 'processing' ? 'Versement approuvé' : 'Versement refusé', `${await orgName(p.data.organizerId)} — ${p.data.amount} ${p.data.currency}`);
  return null;
};

// ---------- Table de routage ----------

// ---------- Appareils (notifications push) ----------

/**
 * Enregistre le jeton FCM d'un appareil. Propriétaire : le compte connecté et/ou l'acheteur d'une commande
 * (clé du lien de commande). Sans l'un des deux, le jeton n'est pas accepté. Idempotent (pas de doublon).
 */
const registerDevice: Handler = async (c) => {
  if (c.ip) await rateLimit(`device:${c.ip}`, 60, 60);
  const token = str(c.body.token, 4096);
  if (token.length < 20) fail(422, 'Jeton invalide');
  const owners: { owner: string; userId: string | null; email: string | null }[] = [];
  if (c.user && c.user.status === 'active') owners.push({ owner: `u:${c.user.id}`, userId: c.user.id, email: null });
  const orderId = str(c.body.orderId, 60);
  if (orderId) {
    const r = await orderAccess(c, orderId, str(c.body.key, 60));
    const email = String(r.data.buyerEmail ?? '').toLowerCase();
    if (email) owners.push({ owner: `e:${email}`, userId: null, email });
  }
  if (!owners.length) fail(401, 'Connectez-vous ou ouvrez le lien de votre commande');
  for (const o of owners)
    await db().query(
      `insert into device_tokens (token, owner, user_id, buyer_email) values ($1,$2,$3,$4)
       on conflict (token, owner) do update set updated_at = now()`, [token, o.owner, o.userId, o.email]);
  return null;
};

/**
 * Position du téléphone pour les alertes « près de chez moi » : seulement si le compte les a gardées activées, arrondie à
 * environ 1 km, et seulement pour un appareil du compte. `clear: true` (ou alertes désactivées) efface la position.
 */
const deviceLocation: Handler = async (c) => {
  const u = auth(c);
  await rateLimit(`devloc:${u.id}`, 30, 60);
  const token = str(c.body.token, 4096);
  if (token.length < 20) fail(422, 'Jeton invalide');
  const off = c.body.clear === true || u.data.notifyNearby === false;
  const pos = off ? null : cleanPosition(c.body.lat, c.body.lng);
  if (!off && !pos) fail(422, 'Position invalide');
  await db().query(
    `update device_tokens set lat = $3, lng = $4, located_at = ${pos ? 'now()' : 'null'} where token = $1 and owner = $2`,
    [token, `u:${u.id}`, pos?.lat ?? null, pos?.lng ?? null]);
  return { stored: !!pos };
};

/** Déconnexion : l'appareil ne reçoit plus les notifications du compte (celles des commandes restent). */
/**
 * Test des notifications : envoie un message à tous les appareils du compte connecté et dit pourquoi rien n'arrive
 * (service Firebase non réglé côté serveur, ou aucun appareil enregistré). Limité à 5 essais par 10 minutes.
 */
const pushTest: Handler = async (c) => {
  const u = auth(c);
  await rateLimit(`pushtest:${u.id}`, 5, 10);
  const configured = pushConfigured();
  const devices = Number((await one<{ n: string }>(`select count(distinct token) as n from device_tokens where user_id = $1`, [u.id]))?.n ?? 0);
  const sent = configured && devices ? await notifyUsers([u.id], { title: 'Notification de test', body: 'Tout fonctionne : vos billets, rappels et alertes arriveront ici.', url: '/compte/notifications', channel: 'updates' }) : 0;
  return { configured, devices, sent };
};

const unregisterDevice: Handler = async (c) => {
  const u = auth(c);
  await db().query(`delete from device_tokens where token = $1 and owner = $2`, [str(c.query.token, 4096), `u:${u.id}`]);
  return null;
};

// ---------- Aperçus de partage (WhatsApp, Facebook, X, Telegram…) ----------


/**
 * Page d'aperçu d'un événement ou d'un organisateur pour les robots de partage (ils n'exécutent pas le JavaScript du site :
 * sans elle, un lien partagé n'aurait ni titre ni image). Vercel y envoie seulement ces robots (voir vercel.json) ; les visiteurs
 * reçoivent le site normal. Données lues dans la base à chaque demande : titre, date, lieu, prix et affiche toujours à jour.
 * Seuls les événements publiés sont montrés ; tout est échappé.
 */
const sharePage: Handler = async (c) => seoPageResponse(str(c.query.kind, 20) || 'e', str(c.query.slug, 120));

/** robots.txt et plan du site : générés à chaque demande à partir de la base (rien à republier quand un contenu paraît ou disparaît). */
const robots: Handler = async () => new Respond(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=0, s-maxage=3600', 'X-Content-Type-Options': 'nosniff' }, robotsTxt());
const sitemap: Handler = async (c) => sitemapResponse(str(c.query.name, 40) || 'index');
/** Image d'aperçu 1200 × 630 d'un événement ou d'un organisateur (PNG). */
const ogImage: Handler = async (c) => {
  const r = await ogImageResponse(c.query.kind === 'o' ? 'o' : 'e', str(c.query.slug, 120));
  return new Binary('image/png', r.png, r.cache, 'apercu.png');
};

// ---------- Avis et notes ----------

/** « Marie Dupont » → « Marie D. » : l'avis public ne montre jamais le nom complet. */
const shortName = (name: string) => {
  const [first, ...rest] = name.trim().split(/\s+/);
  return rest.length ? `${first} ${rest[rest.length - 1]![0]!.toUpperCase()}.` : first || 'Participant';
};

const reviewSummary = async (eventId: string) => {
  const r = await one<{ avg: string | null; n: string }>(`select avg(rating) as avg, count(*) as n from reviews where event_id = $1`, [eventId]);
  return { average: r?.avg ? Math.round(Number(r.avg) * 10) / 10 : 0, count: Number(r?.n ?? 0) };
};

const eventReviews: Handler = async (c) => {
  const e = await eventById(c.params.id);
  if (!e || (e.status !== 'published' && e.status !== 'ended')) fail(404, 'Événement introuvable');
  const items = await docs<Review>(`select data from reviews where event_id = $1 order by created_at desc limit 100`, [e!.id]);
  return { ...(await reviewSummary(e!.id)), items };
};

/** L'acheteur (lien de sa commande) peut donner son avis une fois l'événement terminé. */
const reviewState: Handler = async (c) => {
  const r = await orderAccess(c, str(c.query.order, 60), str(c.query.k, 60));
  const ev = await eventById(r.data.eventId);
  const mine = (await docs<Review>(`select data from reviews where order_id = $1`, [r.data.id]))[0] ?? null;
  const nowLocal = new Date().toLocaleString('sv-SE', { timeZone: 'America/Port-au-Prince' }).replace(' ', 'T');
  const over = !!ev && localMs(ev.end) < Date.parse(`${nowLocal}Z`);
  return { canReview: !mine && over && r.data.status === 'paid', over, review: mine };
};

/**
 * Note d'un événement (1 à 5 étoiles) depuis sa page : toute personne connectée peut noter un événement publié,
 * même s'il n'a pas encore eu lieu. Une note par personne : la nouvelle remplace la précédente.
 * Une note déjà donnée avec le lien d'une commande est reprise (jamais deux notes pour la même personne).
 */
async function ratingKey(u: UserRow, eventId: string) {
  const order = await one<{ id: string }>(
    `select o.id from orders o join reviews r on r.order_id = o.id where o.event_id = $1 and o.status = 'paid' and (o.user_id = $2 or lower(o.buyer_email) = lower($3)) limit 1`,
    [eventId, u.id, u.email ?? '']);
  return order?.id ?? `acct:${u.id}:${eventId}`;
}
const myEventRating: Handler = async (c) => {
  const u = auth(c);
  const ev = await eventById(c.params.id);
  if (!ev || (ev.status !== 'published' && ev.status !== 'ended')) fail(404, 'Événement introuvable');
  const mine = (await docs<Review>(`select data from reviews where order_id = $1`, [await ratingKey(u, ev!.id)]))[0] ?? null;
  return { canRate: true, rating: mine?.rating ?? 0, comment: mine?.comment ?? '' };
};
const rateEvent: Handler = async (c) => {
  const u = auth(c);
  const ev = await eventById(c.params.id);
  if (!ev || (ev.status !== 'published' && ev.status !== 'ended')) fail(404, 'Événement introuvable');
  const rating = Number(c.body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) fail(422, 'Choisissez une note de 1 à 5');
  await rateLimit(`rate-event:${u.id}`, 60, 60);
  const key = await ratingKey(u, ev!.id);
  const comment = typeof c.body.comment === 'string' ? str(c.body.comment, 1000) : undefined;
  const cur = (await docs<Review>(`select data from reviews where order_id = $1`, [key]))[0];
  if (cur) {
    const next: Review = { ...cur, rating, comment: comment ?? cur.comment };
    await db().query(`update reviews set rating = $2, data = $3 where id = $1`, [cur.id, rating, JSON.stringify(next)]);
  } else {
    const rv: Review = { id: newId('rv'), eventId: ev!.id, rating, comment: comment ?? '', author: shortName((u.data.name as string) ?? ''), createdAt: new Date().toISOString() };
    await db().query(`insert into reviews (id, event_id, order_id, rating, created_at, data) values ($1,$2,$3,$4,$5,$6)`, [rv.id, rv.eventId, key, rv.rating, rv.createdAt, JSON.stringify(rv)]);
    await safely(async () => {
      const ids = await organizerUserIds(ev!.organizerId);
      await notifyUsers(ids, { title: 'Nouvelle note', body: `${rv.author} a noté « ${ev!.title} » ${rv.rating}/5`, url: '/organisateur/avis', channel: 'sales' });
    });
  }
  return { ...(await reviewSummary(ev!.id)), rating };
};

/** Taux de change : valeur, origine (automatique ou fixée à la main) et date. Administration seulement. */
const getRate: Handler = async (c) => {
  admin(c);
  await refreshRate(true);
  return { usdToHtg: RATES.USD, manual: rateMeta.manual, source: rateMeta.source, at: rateMeta.at };
};
/** L'administration fixe le taux à la main (mode manuel : plus de mise à jour automatique) ou revient au mode automatique. */
const putRate: Handler = async (c) => {
  admin(c);
  if (c.body.mode === 'auto') {
    const cur = await one<{ value: Record<string, unknown> }>(`select value from settings where key = 'rate'`);
    await upsert('settings', { key: 'rate', value: { ...(cur?.value ?? {}), manual: false, source: 'automatique' } });
    rateLoadedAt = 0;
    const r = await updateMarketRate();
    await audit(c, 'Taux de change : retour au mode automatique', `1 USD = ${r.rate} HTG`);
    await refreshRate(true);
    return { usdToHtg: RATES.USD, manual: rateMeta.manual, source: rateMeta.source, at: rateMeta.at, updated: r.updated };
  }
  const v = Number(c.body.usdToHtg);
  if (!Number.isFinite(v) || v < 10 || v > 10_000) fail(422, 'Indiquez un taux entre 10 et 10 000 gourdes pour 1 dollar');
  const rate = Math.round(v * 100) / 100;
  await upsert('settings', { key: 'rate', value: { usdToHtg: rate, rates: { USD: rate }, source: 'manuel', at: new Date().toISOString(), manual: true } });
  setRates({ USD: rate });
  await refreshRate(true);
  await audit(c, 'Taux de change fixé à la main', `1 USD = ${rate} HTG`);
  return { usdToHtg: RATES.USD, manual: true, source: rateMeta.source, at: rateMeta.at };
};

const createReview: Handler = async (c) => {
  const r = await orderAccess(c, str(c.body.orderId, 60), str(c.body.key, 60));
  if (r.data.status !== 'paid') fail(409, 'Seules les commandes payées peuvent être notées');
  const ev = await eventById(r.data.eventId);
  if (!ev) fail(404, 'Événement introuvable');
  const nowLocal = new Date().toLocaleString('sv-SE', { timeZone: 'America/Port-au-Prince' }).replace(' ', 'T');
  if (localMs(ev!.end) >= Date.parse(`${nowLocal}Z`)) fail(409, 'Vous pourrez donner votre avis une fois l’événement terminé');
  const rating = Math.round(Number(c.body.rating));
  if (!(rating >= 1 && rating <= 5)) fail(422, 'Choisissez une note de 1 à 5');
  const rv: Review = {
    id: newId('rv'), eventId: ev!.id, rating, comment: str(c.body.comment, 1000), author: shortName(r.data.buyerName), createdAt: new Date().toISOString(),
  };
  try {
    await db().query(
      `insert into reviews (id, event_id, order_id, rating, created_at, data) values ($1,$2,$3,$4,$5,$6)`,
      [rv.id, rv.eventId, r.data.id, rv.rating, rv.createdAt, JSON.stringify(rv)],
    );
  } catch (e) {
    if ((e as { code?: string }).code === '23505') fail(409, 'Vous avez déjà donné votre avis pour cette commande');
    throw e;
  }
  await safely(async () => {
    const ids = await organizerUserIds(ev!.organizerId);
    await notifyUsers(ids, { title: 'Nouvel avis', body: `${rv.author} a noté « ${ev!.title} » ${rv.rating}/5`, url: '/organisateur/avis', channel: 'sales' });
  });
  return rv;
};

const orgReviews: Handler = async (c) => {
  const orgId = org(c, 'marketing');
  const items = await all<{ data: Review; title: string }>(
    `select r.data, e.data->>'title' as title from reviews r join events e on e.id = r.event_id where e.organizer_id = $1 order by r.created_at desc limit 300`, [orgId]);
  return items.map((x) => ({ ...x.data, eventTitle: x.title }));
};

const replyReview: Handler = async (c) => {
  const orgId = org(c, 'marketing');
  const body = str(c.body.body, 1000);
  if (!body) fail(422, 'Écrivez une réponse');
  const r = await one<{ data: Review; order_id: string }>(`select r.data, r.order_id from reviews r join events e on e.id = r.event_id where r.id = $1 and e.organizer_id = $2`, [c.params.id, orgId]);
  if (!r) fail(404, 'Avis introuvable');
  await db().query(`update reviews set data = data || $2::jsonb where id = $1`, [c.params.id, JSON.stringify({ reply: { body, at: new Date().toISOString() } })]);
  await tellBuyer(r!.order_id, { title: 'L’organisateur a répondu à votre avis', body: body.slice(0, 120), url: '/compte/achats', channel: 'updates' });
  return null;
};

const removeReview: Handler = async (c) => {
  admin(c);
  const r = await one<{ title: string }>(`delete from reviews where id = $1 returning (select data->>'title' from events where id = event_id) as title`, [c.params.id]);
  if (r) await audit(c, 'Avis supprimé', r.title ?? c.params.id);
  return null;
};

/** Début de l'événement sans fuseau (heure locale d'Haïti) lu comme une heure UTC, comme le reste du site. */
const localMs = (iso: string) => Date.parse(iso.length === 16 ? `${iso}:00Z` : `${iso}Z`.replace('ZZ', 'Z'));

/**
 * Rappels (appelé par Vercel Cron avec « Authorization: Bearer $CRON_SECRET ») : la veille, le jour même
 * à partir de 8 h, et dans les 4 heures qui précèdent, pour les détenteurs de billets valables.
 * Chaque rappel n'est envoyé qu'une fois par événement (table notification_log).
 */
/** Boîte de notifications du compte : les 50 dernières, avec le nombre de non lues. */
const myInbox: Handler = async (c) => {
  const u = auth(c);
  const rows = await all<{ id: string; title: string; body: string; url: string | null; channel: string; created_at: Date; read_at: Date | null }>(
    `select id, title, body, url, channel, created_at, read_at from inbox where user_id = $1 order by created_at desc limit 50`, [u.id]);
  const unread = Number((await one<{ n: string }>(`select count(*) as n from inbox where user_id = $1 and read_at is null`, [u.id]))?.n ?? 0);
  const kind = (ch: string) => (ch === 'reminders' ? 'reminder' : ch === 'sales' ? 'sale' : ch === 'updates' ? 'update' : 'system');
  return { unread, items: rows.map((r) => ({ id: r.id, title: r.title, body: r.body, url: r.url ?? undefined, kind: kind(r.channel), date: r.created_at.toISOString(), read: !!r.read_at })) };
};
/** Marque une notification (ou toutes) comme lue. */
const readInbox: Handler = async (c) => {
  const u = auth(c);
  const id = typeof c.body.id === 'string' ? c.body.id : '';
  await db().query(`update inbox set read_at = now() where user_id = $1 and read_at is null and ($2 = '' or id = $2)`, [u.id, id]);
  return { ok: true };
};

const runReminders: Handler = async (c) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || !sameKey(c.authorization?.replace(/^Bearer\s+/i, ''), secret)) fail(401, 'Non autorisé');
  // Paiements en ligne abandonnés depuis plus de 2 h : dernière vérification, puis les places sont libérées
  const stale = await all<{ id: string }>(
    `select id from orders where status = 'pending' and data->>'method' = any($1) and created_at < now() - interval '2 hours'`, [[...ONLINE_METHODS]]);
  for (const o of stale) if ((await checkPayment(o.id)) === 'pending') await dropOrder(o.id);
  const rate = await updateMarketRate().catch(() => null);
  const premium = await premiumMaintenance().catch((e) => (console.error('[premium] maintenance', e), null));
  await sweepWaitlists().catch(() => 0);
  await sweepMedia().catch(() => 0);
  await sweepStories().catch(() => 0);
  await settleBoosts().catch(() => 0);
  // Parrainage : paliers de crédit atteints (invités qui ont payé)
  await syncAllReferralCredits().catch(() => 0);
  // Badge « Fidèle » : rappel 7 jours avant la fin (un événement de plus le renouvelle pour 3 mois)
  for (const r of await loyaltyEnding().catch(() => [])) {
    if (await claimOnce(`loyal-end:${r.user_id}:${r.until.toISOString().slice(0, 10)}`)) await safely(() => notifyUsers([r.user_id], { title: 'Votre badge Fidèle se termine bientôt', body: 'Venez à un événement avant la fin pour le renouveler 3 mois de plus.', url: '/compte', channel: 'updates' }));
  }
  // Rapport après événement : l'équipe est prévenue quand un événement vient de se terminer (dans les 2 derniers jours)
  for (const ev of await docs<EventItem>(`select data from events where status in ('published', 'ended') and start_at < now() - interval '12 hours' and start_at > now() - interval '3 days'`).catch(() => [] as EventItem[])) {
    if (await claimOnce(`report:${ev.id}`)) await safely(async () => { await notifyUsers(await organizerUserIds(ev.organizerId), { title: 'Le rapport de votre événement est prêt', body: `${ev.title} : ventes, présence, pic d’arrivée et avis.`, url: `/organisateur/evenements/${ev.id}/rapport`, channel: 'updates' }); });
  }
  // Sans clé Firebase, les rappels arrivent quand même dans la boîte de notifications du compte (site et application)
  await db().query(`delete from inbox where created_at < now() - interval '90 days'`).catch(() => null);
  const nowLocal = new Date().toLocaleString('sv-SE', { timeZone: 'America/Port-au-Prince' }).replace(' ', 'T');
  const now = Date.parse(`${nowLocal}Z`);
  const today = nowLocal.slice(0, 10);
  const tomorrow = new Date(now + 86_400_000).toISOString().slice(0, 10);
  const hour = Number(nowLocal.slice(11, 13));
  const events = await docs<EventItem>(`select data from events where status = 'published' and start_at > now() - interval '1 day' and start_at < now() + interval '3 days'`);
  let sent = 0;
  for (const ev of events) {
    const start = localMs(ev.start);
    const diffH = (start - now) / 3_600_000;
    if (!Number.isFinite(diffH) || diffH <= 0) continue;
    const day = ev.start.slice(0, 10);
    const kind = diffH <= 4 ? 'soon' : day === today && hour >= 8 ? 'day' : day === tomorrow ? 'eve' : null;
    if (!kind) continue;
    // Après un report, les rappels repartent pour la nouvelle date
    if (!(await claimOnce(`reminder:${kind}:${ev.id}${ev.postponed ? `:${ev.start}` : ''}`))) continue;
    const time = ev.start.slice(11, 16);
    const body = kind === 'eve' ? `${ev.title} a lieu demain à ${time}` : kind === 'day' ? `${ev.title} a lieu aujourd’hui à ${time}` : `${ev.title} commence bientôt (${time})`;
    sent += await notifyHolders(ev.id, { title: 'Rappel', body, url: eventPath(ev), channel: 'reminders' });
  }
  return { sent, premium, rate, push: pushConfigured() };
};

export const routes: [method: string, pattern: string, handler: Handler][] = [
  ...premiumRoutes({ fail, str, auth, admin, org, audit }),
  ...appReleaseRoutes({ fail, str, admin, audit }),
  ...otpRoutes({ fail, auth, checkPassword, hashPassword, rateLimit }),
  ...authFlowRoutes({ fail, admin, rateLimit, toAppUser }),
  ...analyticsRoutes({ fail, str, auth, admin, org, audit }),
  ...multiEventRoutes({ fail, str, auth, admin, org, audit }),
  ...supportRoutes({ fail, str, auth, admin, org, audit }),
  ...marketingRoutes({ fail, str, auth, admin, org, audit, rateLimit }),
  ...financeRoutes({ fail, str, auth, admin, org, audit, balanceOf }),
  ...boostRoutes({ fail, str, auth, admin, org, audit, rateLimit }),
  ...socialRoutes({ fail, str, auth, org, rateLimit: (k, m, w) => rateLimit(k, m, w), visibleEvent }),
  ...mediaRoutes({ fail, str, auth, rateLimit: (k, m, w) => rateLimit(k, m, w) }),
  ...postRoutes({ fail, str, auth, org, rateLimit: (k, m, w) => rateLimit(k, m, w), visibleEvent }),
  ...streamRoutes({ fail, str, auth, rateLimit: (k, m, w) => rateLimit(k, m, w), visibleEvent, localMs, canManage: (u, ev) => u.role === 'admin' || (u.organizer_id === ev.organizerId && effectivePerms(u).includes('events')) }),
  ...communityRoutes({ fail, str, auth, org, admin, rateLimit: (k, m, w) => rateLimit(k, m, w), visibleEvent, isEnded: eventEnded, publicEvent }),
  ...devApiRoutes({ fail, str, auth, admin, org, audit }),
  ['GET', '/health', async () => {
    // Diagnostic : indique seulement si les réglages sont présents, jamais leur valeur
    const env = { DATABASE_URL: !!process.env.DATABASE_URL, JWT_SECRET: (process.env.JWT_SECRET?.length ?? 0) >= 32 };
    try {
      const ok = !!(await one(`select 1 as ok`));
      // dbLimited : vrai si le site se connecte avec le rôle de base limité (jamais le nom ni le mot de passe)
      return { ok: true, db: ok, dbLimited: dbRestricted(), dbPooled: dbPooled(), env };
    } catch {
      return { ok: false, db: false, env };
    }
  }],
  ['GET', '/bootstrap', bootstrap],
  ['GET', '/me/inbox', myInbox],
  ['GET', '/me/loyalty', async (c) => loyaltyOf(auth(c).id)],
  ['GET', '/me/referral', async (c) => referralOf(auth(c).id)],
  ['POST', '/me/loyalty/gift', claimLoyaltyGift],
  ['GET', '/me/credit', async (c) => ({ balance: await creditBalance(auth(c).id) })],
  ['POST', '/me/referral/claim', async (c) => {
    const u = auth(c);
    await rateLimit(`refclaim:${u.id}`, 10, 60);
    const err = await claimReferral(u.id, str(c.body.code, 20));
    if (err) fail(409, err);
    return referralOf(u.id);
  }],
  ['POST', '/tickets/:id/invite', inviteTicket],
  ['GET', '/invites/:token', peekInvite],
  ['POST', '/invites/:token/accept', acceptInvite],
  ['POST', '/me/inbox/read', readInbox],
  ['POST', '/auth/signup', signup],
  ['POST', '/auth/verify-email', verifyEmail],
  ['POST', '/auth/resend-verification', resendVerification],
  ['POST', '/auth/login', login],
  ['GET', '/auth/me', me],
  ['PATCH', '/auth/me', updateMe],
  ['DELETE', '/auth/me', deleteMe],
  ['POST', '/auth/password', changePassword],
  ['POST', '/auth/organizer', becomeOrganizer],
  ['GET', '/events/:id', getEvent],
  ['GET', '/referrals/:code', referral],
  ['POST', '/promo/validate', validatePromo],
  ['POST', '/reports', reportEvent],
  ['GET', '/events/:id/reviews', eventReviews],
  ['GET', '/reviews/state', reviewState],
  ['GET', '/events/:id/my-rating', myEventRating],
  ['PUT', '/events/:id/rating', rateEvent],
  ['GET', '/admin/rate', getRate],
  ['PUT', '/admin/rate', putRate],
  ['POST', '/reviews', createReview],
  ['GET', '/org/reviews', orgReviews],
  ['POST', '/org/reviews/:id/reply', replyReview],
  ['DELETE', '/admin/reviews/:id', removeReview],
  ['POST', '/files', uploadFile],
  ['GET', '/files/:id', readFile],
  ['GET', '/org/verification', orgVerification],
  ['POST', '/orders', createOrder],
  ['GET', '/orders/:id', getOrder],
  ['POST', '/orders/:id/claim', claimOrder],
  ['POST', '/orders/:id/verify', verifyOrder],
  ['POST', '/pay/webhook', payWebhook],
  ['GET', '/share', sharePage],
  ['GET', '/seo/robots', robots],
  ['GET', '/seo/sitemap', sitemap],
  ['GET', '/og', ogImage],
  ['POST', '/devices', registerDevice],
  ['POST', '/devices/location', deviceLocation],
  ['POST', '/me/push-test', pushTest],
  ['DELETE', '/devices', unregisterDevice],
  ['GET', '/cron/reminders', runReminders],
  ['GET', '/me/tickets', myTickets],
  ['GET', '/me/orders', myOrders],
  ['POST', '/orders/:id/refund', requestRefund],
  ['POST', '/tickets/:id/transfer', transferTicket],
  ['POST', '/tickets/:id/resale', createResale],
  ['DELETE', '/resale/code/:code', cancelResale],
  ['GET', '/resale', listResale],
  ['POST', '/resale/:id/buy', buyResale],

  ['GET', '/org/events', orgEvents],
  ['POST', '/org/events/:id/online', setOrgEventOnline],
  ['GET', '/org/sales', orgSales],
  ['PUT', '/org/events', saveEvent],
  ['POST', '/org/events/:id/status', setEventStatus],
  ['POST', '/org/events/:id/postpone', postponeEvent],
  ['DELETE', '/org/events/:id', deleteEvent],
  ['GET', '/org/events/:id/stats', eventStats],
  ['GET', '/org/events/:id/live', eventLive],
  ['GET', '/org/events/:id/report', eventReport],
  ['GET', '/admin/fraud', async (c) => {
    admin(c);
    const lv = c.query.level === 'high' ? 'high' : c.query.level === 'medium' ? 'medium' : null;
    const rows = await all<{ id: string; order_id: string | null; user_id: string; name: string | null; email: string; amount_htg: number; score: number; level: string; reasons: string[]; blocked: boolean; reviewed_at: Date | null; created_at: Date }>(
      `select s.id, s.order_id, s.user_id, u.data->>'name' as name, s.email, s.amount_htg, s.score, s.level, s.reasons, s.blocked, s.reviewed_at, s.created_at
         from order_signals s join users u on u.id = s.user_id where s.level <> 'low' and ($1::text is null or s.level = $1) and ($2::boolean or s.reviewed_at is null)
        order by s.created_at desc limit 200`, [lv, c.query.all === '1']);
    return rows.map((r) => ({ id: r.id, orderId: r.order_id, userId: r.user_id, name: r.name ?? '', email: r.email, amountHTG: r.amount_htg, score: r.score, level: r.level, reasons: r.reasons, blocked: r.blocked, reviewed: !!r.reviewed_at, createdAt: r.created_at.toISOString() }));
  }],
  ['POST', '/admin/fraud/:id/review', async (c) => {
    const u = admin(c);
    const r = await one(`update order_signals set reviewed_at = now(), reviewed_by = $2 where id = $1 returning id`, [c.params.id, u.id]);
    if (!r) fail(404, 'Signal introuvable');
    return null;
  }],
  ['PUT', '/org/profile', saveOrganizer],
  ['GET', '/org/attendees', attendees],
  ['POST', '/org/checkin/lookup', checkinLookup],
  ['GET', '/org/checkin/offline', checkinOffline],
  ['POST', '/org/events/:id/offline/rotate', rotateOffline],
  ['POST', '/org/checkin/sync', checkinSync],
  ['POST', '/org/checkin', checkin],
  ['GET', '/org/promos', listPromos],
  ['PUT', '/org/promos', savePromo],
  ['GET', '/org/team', listTeam],
  ['POST', '/org/team', inviteMember],
  ['GET', '/org/activity', teamActivity],
  ['PATCH', '/org/team/:id', updateMember],
  ['DELETE', '/org/team/:id', removeMember],
  ['GET', '/org/refunds', listRefunds],
  ['POST', '/org/refunds/:id', decideRefund],
  ['GET', '/org/payouts', listPayouts],
  ['GET', '/org/payouts/events', payoutEvents],
  ['POST', '/org/payouts', requestPayout],
  ['GET', '/org/balance', balance],
  ['POST', '/org/payouts/security', payoutChallenge],
  ['GET', '/org/campaigns', listCampaigns],
  ['PUT', '/org/campaigns', saveCampaign],
  ['GET', '/org/ambassadors', listAmbassadors],
  ['PUT', '/org/ambassadors', saveAmbassador],

  ['PUT', '/admin/fees', saveFees],
  ['GET', '/geo', getGeo],
  ['POST', '/app/announce', announceApp],
  ['GET', '/legal', getLegal],
  ['PUT', '/admin/legal', saveLegal],
  ['PUT', '/admin/site', saveSite],
  ['GET', '/admin/audit', listAudit],
  ['GET', '/admin/stats', platformStats],
  ['PUT', '/admin/targets', saveTarget],
  ['DELETE', '/admin/targets/:id', removeTarget],
  ['GET', '/admin/orders', adminOrders],
  ['POST', '/admin/orders/:id/confirm', confirmOrderPayment],
  ['DELETE', '/admin/orders/:id', deleteOrder],
  ['GET', '/admin/users', listUsers],
  ['GET', '/admin/users/:id', userDetail],
  ['PATCH', '/admin/users/:id', updateUser],
  ['POST', '/admin/users/:id/organizer', adminNameOrganizer],
  ['GET', '/admin/events', adminEvents],
  ['POST', '/admin/events/:id/moderate', moderateEvent],
  ['POST', '/admin/events/:id/online', setEventOnline],
  ['GET', '/admin/reports', listReports],
  ['POST', '/admin/reports/:id', setReportStatus],
  ['GET', '/admin/disputes', listDisputes],
  ['POST', '/admin/disputes/:id/resolve', resolveDispute],
  ['POST', '/admin/disputes/:id/messages', disputeMessage],
  ['GET', '/admin/payouts', adminPayouts],
  ['POST', '/admin/payouts/:id', setPayoutStatus],
];


