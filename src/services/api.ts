/**
 * Couche d'accès aux données.
 *
 * Pour l'instant chaque fonction lit/écrit les données de démonstration en mémoire
 * avec une latence simulée. Pour brancher le backend, remplacez le corps de chaque
 * fonction par un appel `http(...)` — les signatures sont le contrat attendu par l'UI.
 */
import * as db from '@/data/mock';
import type {
  Ambassador, AppUser, DisplayCurrency, Lang, Attendee, AuditEntry, Campaign, CategoryId, Currency, Dispute, EventItem, IssuedTicket, Order, Organizer,
  PaymentMethod, Payout, PlatformTarget, PromoCode, RefundRequest, Report, Review, SeatMapConfig, TeamMember, VerificationRequest,
} from '@/types';
import { payoutState, refundDaysOf, postponeRefundOpen, refundOpen, type PayoutReason } from '@/lib/payouts';
import { convert, RATES, setRates, setUsdToHtg, ticketCode, uid, USD_TO_HTG } from '@/lib/format';
import { defaultSiteInfo, type SiteInfo } from '@/lib/legalDoc';
import { browserCountry, countryOfEvent, DEFAULT_PLACE, EMPTY_PROFILE, nearestKnownCity, norm, proximityTier, tasteScore, tasteWeights, type Place, type TasteProfile } from '@/data/countries';
import type { LegalDoc } from '@/data/legalDefaults';
import { DEFAULT_FEES, type FeeSettings } from '@/lib/fees';
import { ApiError } from '@/lib/errors';
import { isBoosted } from '@/lib/boost';
import { blobToBase64, blobToDataUrl } from '@/lib/image';
import { activeTier } from '@/lib/pricing';

export const API_URL = import.meta.env.VITE_API_URL ?? '';
/** Mode démo : actif tant qu'aucun backend n'est configuré (affiche les aides de test). */
export const DEMO = !API_URL;

// Latence simulée de la démo (désactivée dans les tests)
const wait = (ms = 250) => (import.meta.env.MODE === 'test' ? Promise.resolve() : new Promise((r) => setTimeout(r, ms)));
const clone = <T,>(v: T): T => structuredClone(v);

/** Événement global émis quand le serveur répond 401 (session expirée). */
export const UNAUTHORIZED_EVENT = 'e509:unauthorized';

/** Client HTTP prêt pour le futur backend. */
export async function http<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = localStorage.getItem('e509.token');
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        // Session serveur par cookie HttpOnly (« cookie » = simple témoin local, jamais un secret) ; en-tête CSRF toujours envoyé
        'X-E509-CSRF': '1',
        ...(token && token !== 'cookie' && !token.startsWith('demo.') ? { Authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
    });
  } catch {
    throw new ApiError(0, 'Réseau indisponible');
  }
  if (res.status === 401) {
    localStorage.removeItem('e509.token');
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const b = body as { message?: string; code?: string };
    throw new ApiError(res.status, b.message ?? res.statusText, undefined, b.code);
  }
  return res.status === 204 ? (undefined as T) : (res.json() as Promise<T>);
}

// ---------- Mode API : cache local et session ----------

/** Paramètre ?org= : seul un administrateur peut agir sur une autre organisation (vérifié côté serveur). */
const orgQ = (orgId?: string) => (orgId ? `?org=${encodeURIComponent(orgId)}` : '');

/** Remplace le contenu d'un tableau du cache sans changer sa référence (les écrans le lisent directement). */
function replaceAll<T>(target: T[], items: T[]) {
  target.splice(0, target.length, ...items);
}
function cacheEvent(e: EventItem) {
  const i = db.events.findIndex((x) => x.id === e.id);
  if (i >= 0) db.events[i] = e;
  else db.events.unshift(e);
  return clone(e);
}
function cacheEvents(list: EventItem[]) {
  for (const e of list) cacheEvent(e);
  return clone(list);
}
function patchCachedEvent(id: string, patch: Partial<EventItem>) {
  const e = db.events.find((x) => x.id === id);
  if (e) Object.assign(e, patch);
}
function cacheOrganizer(o: Organizer) {
  const i = db.organizers.findIndex((x) => x.id === o.id);
  if (i >= 0) db.organizers[i] = o;
  else db.organizers.push(o);
  return clone(o);
}

interface Bootstrap {
  events: EventItem[];
  organizers: Organizer[];
  /** Démonstration seulement : le serveur ne publie jamais la liste des ambassadeurs. */
  ambassadors?: Pick<Ambassador, 'id' | 'name' | 'code' | 'commission'>[];
  fees: FeeSettings;
  /** Taux de change du jour (gourdes pour 1 dollar). */
  rate?: number;
  /** Taux de toutes les devises : gourdes pour 1 unité. */
  rates?: Partial<Record<DisplayCurrency, number>>;
  site?: Partial<SiteInfo>;
  customCommissions?: { organizerId: string; rate: number; reason: string }[];
}
const BOOT_KEY = 'e509.cache.bootstrap';

function applyBootstrap(b: Bootstrap) {
  replaceAll(db.events, b.events);
  replaceAll(db.organizers, b.organizers);
  replaceAll(db.ambassadors, (b.ambassadors ?? []).map((a) => ({ clicks: 0, sales: 0, revenue: 0, ...a })));
  replaceAll(db.customCommissions, []);
  Object.assign(feeSettings, b.fees);
  if (typeof b.rate === 'number') setUsdToHtg(b.rate);
  if (b.rates) setRates(b.rates);
  if (b.site) Object.assign(siteInfo, b.site);
  // Données propres à la démo : vides tant que le serveur ne les a pas fournies
  for (const list of [db.myTickets, db.myOrders, db.notifications, db.attendees, db.resaleListings, db.promoCodes, db.team, db.refunds, db.payouts, db.campaigns, db.users, db.disputes, db.reports, db.verificationRequests, db.auditLog, db.platformTargets, db.platformOrders] as unknown[][])
    list.length = 0;
}

/**
 * Charge le catalogue (événements, organisateurs, réglages de frais) avant le premier affichage.
 * Hors ligne, la dernière copie enregistrée est utilisée.
 */
export async function hydrate() {
  if (DEMO) return;
  try {
    const b = await http<Bootstrap>('/bootstrap');
    applyBootstrap(b);
    writeLocal(BOOT_KEY, b);
  } catch (e) {
    const cached = readLocal<Bootstrap>(BOOT_KEY);
    if (!cached) throw e;
    applyBootstrap(cached);
  }
}

/** Recharge le catalogue (par exemple après connexion, pour voir les brouillons de son organisation). */
export async function refreshCatalog() {
  if (!DEMO) await hydrate().catch(() => {});
}

export interface Session_ {
  /** Absent avec les sessions par cookie (connexion Google, passkey, ancienne connexion). */
  token?: string;
  user: AppUser;
}
export function signIn(email: string, password: string) {
  return http<Session_>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
}
export interface SignUpInput {
  /** Preuve signée par le serveur que le numéro a été confirmé par code WhatsApp. */
  phoneProof?: string;
  name: string;
  email: string;
  password: string;
  country?: string;
  phone?: string;
  acceptTerms?: boolean;
  /** Champ piège (doit rester vide). */
  website?: string;
}
export function signUp(input: SignUpInput) {
  return http<Session_>('/auth/signup', { method: 'POST', body: JSON.stringify(input) });
}
export function verifyEmail(token: string) {
  return http<{ ok: true }>('/auth/verify-email', { method: 'POST', body: JSON.stringify({ token }) });
}
export function resendVerification() {
  return http<{ sent: boolean }>('/auth/resend-verification', { method: 'POST' });
}
export function fetchMe() {
  return http<AppUser>('/auth/me');
}

/**
 * Cherche une session par cookie sans rien déclencher si elle n'existe pas (pas de « session expirée » pour un simple visiteur) :
 * au retour de Google, le serveur a déposé le cookie mais le site n'a encore aucun profil en mémoire.
 */
export async function probeSession(): Promise<AppUser | null> {
  if (DEMO) return null;
  try {
    const res = await fetch(`${API_URL}/auth/me`, { headers: { 'X-E509-CSRF': '1' } });
    if (!res.ok) return null;
    const me = (await res.json()) as AppUser;
    return me && typeof me.id === 'string' ? me : null;
  } catch {
    return null;
  }
}

// ---------- Connexion Google, passkeys, sécurité du compte (le serveur décide de tout) ----------

export interface AuthConfig { google: boolean; passkeys: boolean; termsVersion?: string }
export async function authConfig(): Promise<AuthConfig> {
  if (DEMO) return { google: false, passkeys: false };
  return http<AuthConfig>('/auth/config').catch(() => ({ google: false, passkeys: false }));
}
/** Adresse de départ de la connexion Google (navigation complète : le navigateur quitte le site puis revient). */
export const googleUrl = (purpose: 'login' | 'link' | 'reauth', next?: string) => `${API_URL}/auth/google/start?purpose=${purpose}${next ? `&next=${encodeURIComponent(next)}` : ''}`;
/** Ferme la session côté serveur (sans passer par http() pour ne pas relancer la déconnexion en cas de 401). */
export function serverLogout() {
  if (DEMO) return;
  let t: string | null = null;
  try { t = localStorage.getItem('e509.token'); } catch { /* ignoré */ }
  const legacy: Record<string, string> = t && t !== 'cookie' && !t.startsWith('demo.') ? { Authorization: `Bearer ${t}` } : {};
  void fetch(`${API_URL}/auth/logout`, { method: 'POST', headers: { 'X-E509-CSRF': '1', ...legacy } }).catch(() => {});
}
export interface SignupPending { pending: boolean; email?: string; givenName?: string; familyName?: string; picture?: string; country?: string; city?: string }
export const signupPending = () => http<SignupPending>('/auth/signup/pending');
export interface QuestionDraft { question: string; answer: string }
export interface ProfileDraft { givenName: string; familyName: string; country: string; city: string; username?: string; questions: QuestionDraft[]; acceptTerms: boolean; acceptPrivacy: boolean }
export const signupComplete = (p: ProfileDraft) => http<Session_>('/auth/signup/complete', { method: 'POST', body: JSON.stringify(p) });
export const profileComplete = (p: ProfileDraft) => http<{ user: AppUser }>('/auth/profile/complete', { method: 'POST', body: JSON.stringify(p) });

export interface SecuritySummary {
  recentAuth: boolean;
  authComplete: boolean;
  google: { email: string; since: string } | null;
  canUndoGoogleChange: boolean;
  passkeys: { id: string; name: string; createdAt: string; lastUsedAt: string | null; synced: boolean }[];
  questions: { count: number; updatedAt: string | null };
  recoveryCodes: { remaining: number };
  events: { event: string; at: string; ip: string | null; detail: Record<string, unknown> }[];
  recoveryRequests: { id: string; status: string; createdAt: string; executeAfter: string | null }[];
}
export interface DeviceSession { id: string; device: string; ip: string | null; method: string | null; createdAt: string; lastSeenAt: string; current: boolean }
const jpost = <T,>(path: string, body: unknown = {}) => http<T>(path, { method: 'POST', body: JSON.stringify(body) });
export const securitySummary = () => http<SecuritySummary>('/auth/security');
export const listDeviceSessions = () => http<DeviceSession[]>('/auth/sessions');
export const revokeDeviceSession = (id: string) => http<{ ok: true }>(`/auth/sessions/${id}`, { method: 'DELETE' });
export const revokeOtherSessions = () => jpost<{ revoked: number }>('/auth/sessions/revoke-others');
export const replaceQuestions = (questions: QuestionDraft[]) => jpost('/auth/security/questions', { questions });
export const generateRecoveryCodes = () => jpost<{ codes: string[]; remaining: number }>('/auth/security/recovery-codes');
export const revokeRecoveryCodes = () => jpost<{ revoked: number }>('/auth/security/recovery-codes/revoke');
export const reauthWithCode = (code: string) => jpost('/auth/reauth/recovery-code', { code });
export const reauthPasskeyOptions = () => jpost<{ options: unknown; challengeId: string }>('/auth/reauth/passkey/options');
export const reauthPasskeyVerify = (challengeId: string, response: unknown) => jpost('/auth/reauth/passkey/verify', { challengeId, response });
export const passkeyRegisterOptions = () => jpost<{ options: unknown; challengeId: string }>('/auth/passkeys/register/options');
export const passkeyRegisterVerify = (challengeId: string, response: unknown, name: string) => jpost('/auth/passkeys/register/verify', { challengeId, response, name });
export const deletePasskey = (id: string) => http<{ ok: true }>(`/auth/passkeys/${id}`, { method: 'DELETE' });
export const passkeyLoginOptions = () => jpost<{ options: unknown; challengeId: string }>('/auth/passkeys/login/options');
export const passkeyLoginVerify = (challengeId: string, response: unknown) => jpost<Session_>('/auth/passkeys/login/verify', { challengeId, response });
export const linkPending = (token: string) => http<{ email: string }>(`/auth/google/link/pending?token=${encodeURIComponent(token)}`);
export const linkConfirm = (token: string) => jpost<{ ok: true; authComplete: boolean }>('/auth/google/link/confirm', { token, confirm: true });
export const linkUndo = () => jpost('/auth/google/link/undo');
export const cancelRecoveryRequest = (id: string) => jpost(`/auth/security/recovery-requests/${id}/cancel`);

// Récupération sans accès à Google
export const recoveryStart = (identifier: string) => jpost<{ recoveryToken: string }>('/auth/recovery/start', { identifier });
export const recoveryPasskeyOptions = (recoveryToken: string) => jpost<{ options: unknown; challengeId: string }>('/auth/recovery/passkey/options', { recoveryToken });
export const recoveryPasskeyVerify = (recoveryToken: string, challengeId: string, response: unknown) => jpost('/auth/recovery/passkey/verify', { recoveryToken, challengeId, response });
export const recoveryCode = (recoveryToken: string, code: string) => jpost('/auth/recovery/code', { recoveryToken, code });
export const recoveryQuestions = (recoveryToken: string) => jpost<{ questions: string[] }>('/auth/recovery/questions/list', { recoveryToken });
export const recoveryAnswers = (recoveryToken: string, answers: string[]) => jpost('/auth/recovery/questions/answer', { recoveryToken, answers });
export const recoveryGoogle = (recoveryToken: string) => jpost<{ url: string }>('/auth/recovery/google', { recoveryToken });
export const assistCreate = (identifier: string, reason: string, contact: string) => jpost<{ requestToken: string }>('/auth/recovery/assist', { identifier, reason, contact });
export const assistStatus = (requestToken: string) => jpost<{ status: string; executeAfter: string | null; ready: boolean }>('/auth/recovery/assist/status', { requestToken });
export const assistGoogle = (requestToken: string) => jpost<{ url: string }>('/auth/recovery/assist/google', { requestToken });
export interface AdminRecoveryRequest { id: string; status: string; reason: string; contact: string | null; identifier: string; created_at: string; decided_at: string | null; execute_after: string | null; note: string | null; user_id: string | null; email: string | null; name: string | null; recent_events: string; decided_by: string | null }
export const adminRecoveryRequests = () => http<AdminRecoveryRequest[]>('/admin/recovery-requests');
export const adminDecideRecovery = (id: string, action: 'approve' | 'reject' | 'block', note: string) => jpost(`/admin/recovery-requests/${id}/decide`, { action, note });
export function updateProfile(patch: Partial<Pick<AppUser, 'name' | 'phone' | 'city' | 'notifyNearby' | 'avatarUrl'>>) {
  return http<AppUser>('/auth/me', { method: 'PATCH', body: JSON.stringify(patch) });
}
export function becomeOrganizer(input: { orgName: string; country: string }) {
  return http<AppUser>('/auth/organizer', { method: 'POST', body: JSON.stringify(input) });
}
export function fetchMyTickets() {
  return http<IssuedTicket[]>('/me/tickets');
}
export function fetchMyOrders() {
  return http<Order[]>('/me/orders');
}

// ---------- Événements ----------

export interface EventFilters {
  q?: string;
  city?: string;
  /** Pays du lieu (code à 2 lettres). */
  country?: string;
  category?: CategoryId | '';
  when?: '' | 'today' | 'weekend' | 'week' | 'month';
  price?: '' | 'free' | 'paid';
  maxPrice?: number;
  online?: boolean;
  /** Position de l'utilisateur, pour le tri « Près de chez moi ». */
  place?: Place;
  /** Goûts de l'utilisateur (catégories choisies, favoris, billets, événements consultés) pour le tri « Pour vous ». */
  profile?: TasteProfile;
  sort?: 'near' | 'date' | 'popular' | 'price';
}

/** Position probable de l'utilisateur : pays (et ville) de sa connexion, fournis par le serveur ; sinon la langue du navigateur. */
export async function detectPlace(): Promise<Pick<Place, 'country' | 'city'> | null> {
  if (!DEMO) {
    try {
      const g = await http<{ country: string | null; city: string | null }>('/geo');
      if (g.country) return { country: g.country, city: g.city ?? '' };
    } catch {
      /* hors ligne : on essaie la langue */
    }
  }
  const c = browserCountry();
  return c ? { country: c, city: '' } : null;
}

/**
 * Position réelle de l'utilisateur (GPS), avec son autorisation : rattachée à la ville connue la plus proche.
 * Hors d'un rayon de 60 km d'une ville connue, seul le pays de la connexion reste utilisé.
 */
export function locateByGps(): Promise<Pick<Place, 'country' | 'city'> | null> {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const near = nearestKnownCity(pos.coords.latitude, pos.coords.longitude);
        resolve(near ? { country: near.country, city: near.city } : null);
      },
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 10 * 60_000 },
    );
  });
}

export function minPrice(e: EventItem) {
  return Math.min(...e.tickets.map((t) => activeTier(t).price));
}

export async function listEvents(f: EventFilters = {}): Promise<EventItem[]> {
  // En mode API, le catalogue public est chargé au démarrage (hydrate) puis filtré ici
  if (DEMO) await wait();
  const now = new Date();
  // Les événements privés (visibles seulement par leur organisation, l'administration et les acheteurs) ne figurent dans aucune liste publique
  let list = db.events.filter((e) => e.status === 'published' && !e.private);
  if (f.q) {
    const q = plainText(f.q);
    list = list.filter((e) =>
      [e.title, e.description, e.venue?.city, e.venue?.name, getOrganizer(e.organizerId)?.name, ...(e.tags ?? [])].some((s) => s && plainText(s).includes(q)),
    );
  }
  if (f.country) list = list.filter((e) => countryOfEvent(e) === f.country);
  if (f.city) list = list.filter((e) => e.venue && norm(e.venue.city) === norm(f.city!));
  if (f.category) list = list.filter((e) => e.categories.includes(f.category as CategoryId));
  if (f.online) list = list.filter((e) => !!e.online);
  if (f.price === 'free') list = list.filter((e) => e.tickets.some((t) => t.price === 0));
  if (f.price === 'paid') list = list.filter((e) => e.tickets.some((t) => t.price > 0));
  if (f.maxPrice != null) list = list.filter((e) => minPrice(e) <= f.maxPrice!);
  if (f.when) {
    const end = new Date(now);
    if (f.when === 'today') end.setHours(23, 59);
    if (f.when === 'weekend') end.setDate(now.getDate() + ((7 - now.getDay()) % 7) + 1);
    if (f.when === 'week') end.setDate(now.getDate() + 7);
    if (f.when === 'month') end.setMonth(now.getMonth() + 1);
    list = list.filter((e) => new Date(e.start) <= end && new Date(e.end) >= now);
  }
  const sort = f.sort ?? 'date';
  // Classement transparent : seul le tri « Populaires » reçoit le coup de pouce des organisateurs vérifiés (date et prix jamais modifiés)
  const boosted = (e: EventItem) => e.views * (1 + (db.organizers.find((o) => o.id === e.organizerId)?.priority ?? 0) / 100);
  // Événements sponsorisés (boost payant) : en tête de « Populaires », étiquetés « Sponsorisé » ; date et prix ne bougent jamais
  const sponsored = (e: EventItem) => (isBoosted(e) ? 1 : 0);
  // « Près de chez moi » : même ville, puis même pays, puis le reste ; à proximité égale, par date. Date et prix ne sont jamais modifiés.
  const place = f.place ?? DEFAULT_PLACE;
  const weights = tasteWeights(f.profile ?? EMPTY_PROFILE, db.events);
  list = [...list].sort((a, b) =>
    sort === 'near' ? proximityTier(a, place) - proximityTier(b, place) || tasteScore(b, weights) - tasteScore(a, weights) || a.start.localeCompare(b.start) : sort === 'popular' ? sponsored(b) - sponsored(a) || boosted(b) - boosted(a) : sort === 'price' ? minPrice(a) - minPrice(b) : a.start.localeCompare(b.start),
  );
  return clone(list);
}

export async function getEvent(idOrSlug: string) {
  if (!DEMO) {
    const ev = await http<EventItem>(`/events/${encodeURIComponent(idOrSlug)}`).catch((e) => (e instanceof ApiError && e.status === 404 ? null : Promise.reject(e)));
    // Un événement privé ouvert par son lien n'est pas dans le catalogue : on le garde en mémoire pour la commande
    if (ev?.private) cacheEvent(ev);
    return ev;
  }
  await wait(150);
  const e = db.events.find((x) => x.id === idOrSlug || x.slug === idOrSlug);
  return e ? clone(e) : null;
}

/** Recherche sans tenir compte des majuscules ni des accents. */
const plainText = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Organisateurs dont le nom contient la recherche (2 lettres au moins) : les vérifiés et les plus suivis d'abord. */
export function searchOrganizers(text: string, max = 8) {
  const q = plainText(text);
  if (q.length < 2) return [];
  return db.organizers.filter((o) => plainText(o.name).includes(q))
    .sort((a, b) => Number(b.verified) - Number(a.verified) || b.followers - a.followers).slice(0, max);
}

/** Événement déjà chargé (cartes sponsorisées : le serveur ne renvoie que des identifiants). */
export const getEventById = (id: string) => db.events.find((e) => e.id === id) ?? null;

export function getOrganizer(idOrSlug: string) {
  // Les anciennes adresses d'une page (changées par l'organisateur) continuent de fonctionner
  return db.organizers.find((o) => o.id === idOrSlug || o.slug === idOrSlug) ?? db.organizers.find((o) => o.oldSlugs?.includes(idOrSlug)) ?? null;
}

export async function getOrganizerPage(slug: string) {
  await wait(150);
  const org = getOrganizer(slug);
  if (!org) return null;
  const evs = db.events.filter((e) => e.organizerId === org.id && e.status === 'published' && !e.private);
  return clone({ org, events: evs });
}

/** Reporter un événement : nouvelle date et motif ; les acheteurs sont prévenus. */
export async function postponeEvent(id: string, start: string, end: string, reason: string) {
  if (!DEMO) {
    const r = await http<{ event: EventItem; holders: number }>(`/org/events/${encodeURIComponent(id)}/postpone`, { method: 'POST', body: JSON.stringify({ start, end, reason }) });
    const i = db.events.findIndex((x) => x.id === id);
    if (i >= 0) db.events[i] = r.event;
    return r.holders;
  }
  await wait(300);
  const e = db.events.find((x) => x.id === id);
  if (e) Object.assign(e, { start, end, postponed: { from: e.start, at: new Date().toISOString(), reason } });
  return 0;
}

export async function saveOrganizer(id: string, patch: Partial<Organizer>) {
  if (!DEMO) return cacheOrganizer(await http<Organizer>('/org/profile', { method: 'PUT', body: JSON.stringify(patch) }));
  await wait(300);
  const o = db.organizers.find((x) => x.id === id);
  if (o) Object.assign(o, patch);
  return o ? clone(o) : null;
}

/** Dates proposées pour un événement récurrent ou multi-sessions. */
export function occurrences(e: EventItem): { id: string; label: string; start: string; end: string }[] {
  if (e.sessions?.length) return e.sessions.map((s) => ({ id: s.id, label: s.label, start: s.start, end: s.end }));
  if (!e.recurring) return [];
  const out: { id: string; label: string; start: string; end: string }[] = [];
  const first = new Date(e.start);
  const last = new Date(e.end);
  const durationMs = 2 * 3600 * 1000;
  for (let d = new Date(first), i = 0; d <= last && i < 12; i++) {
    const start = new Date(d);
    out.push({ id: `occ${i}`, label: start.toISOString(), start: start.toISOString(), end: new Date(start.getTime() + durationMs).toISOString() });
    if (e.recurring === 'weekly') d.setDate(d.getDate() + 7);
    else d.setMonth(d.getMonth() + 1);
  }
  return out;
}

export async function listOrganizerEvents(orgId = 'org1') {
  if (!DEMO) return http<EventItem[]>(`/org/events${orgQ(orgId)}`);
  await wait();
  return clone(db.events.filter((e) => e.organizerId === orgId));
}

export async function saveEvent(e: EventItem) {
  if (!DEMO) return cacheEvent(await http<EventItem>('/org/events', { method: 'PUT', body: JSON.stringify(e) }));
  await wait(500);
  const i = db.events.findIndex((x) => x.id === e.id);
  const was = i >= 0 ? db.events[i] : undefined;
  // Mode démo : même règle que le serveur (adresse secrète stable, renouvelée sur demande ; adresse lisible hors privé)
  const rand = () => `p-${Array.from({ length: 20 }, () => Math.floor(Math.random() * 16).toString(16)).join('')}`;
  const out: EventItem = { ...e, rotateLink: undefined, private: e.private ? true : undefined };
  if (e.private) out.slug = was?.private && was.slug && !e.rotateLink ? was.slug : rand();
  else if (was?.private && e.slug.startsWith('p-')) out.slug = `${e.title.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'evenement'}-${Math.random().toString(36).slice(2, 6)}`;
  if (i >= 0) db.events[i] = clone(out);
  else db.events.unshift(clone(out));
  return clone(out);
}

export async function featureEvent(id: string, on: boolean) {
  await http(`/org/events/${encodeURIComponent(id)}/feature`, { method: 'POST', body: JSON.stringify({ on }) });
  patchCachedEvent(id, { featured: on });
}

export async function setEventStatus(id: string, status: EventItem['status']) {
  if (!DEMO) {
    await http(`/org/events/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) });
    return patchCachedEvent(id, { status });
  }
  await wait(200);
  const e = db.events.find((x) => x.id === id);
  if (e) e.status = status;
}

export async function deleteEvent(id: string) {
  if (!DEMO) return void (await http(`/org/events/${encodeURIComponent(id)}`, { method: 'DELETE' }));
  await wait(200);
  const i = db.events.findIndex((x) => x.id === id);
  if (i >= 0) db.events.splice(i, 1);
}

// ---------- Commandes & billets ----------

export interface CheckoutInput {
  eventId: string;
  /** Utiliser le crédit de parrainage (payé par EVENT509). */
  useCredit?: boolean;
  items: { ticketTypeId: string; qty: number; seats?: string[] }[];
  promo?: PromoCode | null;
  method: PaymentMethod;
  /** Devise choisie par l'acheteur ; les prix sont fixés en gourdes. */
  currency: DisplayCurrency;
  buyer: { name: string; email: string; phone?: string };
  feePercent: number;
  totals: { subtotal: number; discount: number; fees: number; total: number };
  sessionLabel?: string;
  referral?: string;
  /** Lien de suivi de l'organisateur et consentement (case cochée) à recevoir ses actualités. */
  src?: string;
  marketingOptIn?: boolean;
  /** Langue de l'email des billets. */
  lang?: Lang;
}

export interface OrderResult {
  order: Order;
  tickets: IssuedTicket[];
  /** Clé du lien qui permet de retrouver la commande sans compte (mode serveur). */
  accessKey?: string;
  /** L'email des billets est parti (mode serveur, envoi configuré). */
  emailSent?: boolean;
  /** Paiement en ligne : adresse de la page de paiement sécurisée où envoyer l'acheteur. */
  payUrl?: string;
}

/** État du paiement en ligne d'une commande, relu par le serveur auprès de la plateforme de paiement. */
export async function verifyOrderPayment(orderId: string): Promise<'paid' | 'pending' | 'failed' | 'cancelled'> {
  if (DEMO) return 'paid';
  const r = await http<{ status: string }>(`/orders/${encodeURIComponent(orderId)}/verify`, { method: 'POST', body: '{}' });
  return r.status === 'paid' || r.status === 'failed' || r.status === 'cancelled' ? r.status : 'pending';
}

/** Démonstration : comme sur le serveur, la commande est comptée en gourdes (ou en dollars) ; la devise choisie est indicative. */
function demoTotals(input: CheckoutInput) {
  const acc: Currency = input.currency === 'USD' ? 'USD' : 'HTG';
  const k = convert(1, input.currency, acc);
  const r = (v: number) => (acc === 'HTG' ? Math.round(v * k) : Math.round(v * k * 100) / 100);
  const t = input.totals;
  return {
    subtotal: r(t.subtotal), discount: r(t.discount), fees: r(t.fees), total: r(t.total), currency: acc,
    ...(input.currency !== acc ? { displayCurrency: input.currency, displayTotal: t.total } : {}),
  };
}

export async function createOrder(input: CheckoutInput): Promise<OrderResult> {
  if (!DEMO)
    return http('/orders', {
      method: 'POST',
      body: JSON.stringify({ eventId: input.eventId, items: input.items, promoCode: input.promo?.code, method: input.method, currency: input.currency, buyer: input.buyer, sessionLabel: input.sessionLabel, referral: input.referral, lang: input.lang, src: input.src, marketingOptIn: input.marketingOptIn, useCredit: input.useCredit }),
    });
  await wait(1200); // simulation passerelle de paiement
  const ev = db.events.find((e) => e.id === input.eventId)!;
  const order: Order = {
    id: `o${Math.floor(3000 + Math.random() * 6000)}`,
    eventId: input.eventId,
    createdAt: new Date().toISOString(),
    items: input.items.map((it) => ({
      ticketTypeId: it.ticketTypeId, qty: it.qty, seats: it.seats,
      unitPrice: ev.tickets.find((t) => t.id === it.ticketTypeId)!.price,
    })),
    ...demoTotals(input),
    method: input.method,
    status: input.method === 'transfer' ? 'pending' : 'paid',
    buyerName: input.buyer.name,
    buyerEmail: input.buyer.email,
    buyerPhone: input.buyer.phone,
    promoCode: input.promo?.code,
    referral: input.referral,
    sessionLabel: input.sessionLabel,
  };
  const tickets: IssuedTicket[] = [];
  for (const it of input.items) {
    const tt = ev.tickets.find((t) => t.id === it.ticketTypeId)!;
    tt.sold += it.qty;
    for (let i = 0; i < it.qty; i++) {
      tickets.push({
        id: uid('it'), code: ticketCode(), eventId: ev.id, ticketTypeId: tt.id,
        holderName: input.buyer.name, holderEmail: input.buyer.email,
        seat: it.seats?.[i], status: 'valid', orderId: order.id, sessionLabel: input.sessionLabel,
      });
    }
  }
  if (input.referral) {
    const am = db.ambassadors.find((a) => a.code === input.referral);
    if (am) {
      am.sales += tickets.length;
      am.revenue += input.totals.subtotal;
    }
  }
  if (input.promo) {
    const p = db.promoCodes.find((x) => x.id === input.promo!.id);
    if (p) p.used += 1;
  }
  db.platformOrders.unshift(clone(order));
  return { order, tickets };
}

export async function validatePromo(code: string, eventId: string): Promise<PromoCode | null> {
  if (!DEMO) return http<PromoCode | null>('/promo/validate', { method: 'POST', body: JSON.stringify({ code, eventId }) });
  await wait(300);
  const p = db.promoCodes.find((x) => x.code.toUpperCase() === code.trim().toUpperCase());
  if (!p || !p.active || p.used >= p.limit || new Date(p.expiresAt) < new Date()) return null;
  if (p.eventId !== 'all' && p.eventId !== eventId) return null;
  return clone(p);
}

const ROWS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const rowLetter = (i: number) => ROWS[i] ?? `R${i + 1}`;

/** Plan de salle par défaut quand l'organisateur n'en a pas défini. */
export function seatMapOf(e: EventItem): SeatMapConfig {
  return e.seatMap ?? { rows: 10, cols: 16, aisleAfter: 8, zones: [{ ticketTypeId: e.tickets[0]?.id ?? '', fromRow: 0, toRow: 9 }], blocked: [] };
}

/** Places déjà vendues (déterministe pour la démo ; le backend renverra l'état réel). */
export function takenSeats(e: EventItem & { taken?: Record<string, string[]> }, session = ''): Set<string> {
  const map = seatMapOf(e);
  const s = new Set<string>(map.blocked);
  // Mode API : places réellement vendues, renvoyées par le serveur avec l'événement
  if (e.taken) {
    for (const seat of e.taken[session] ?? []) s.add(seat);
    return s;
  }
  const seed = e.id.charCodeAt(1);
  for (let ri = 0; ri < map.rows; ri++)
    for (let c = 1; c <= map.cols; c++) if ((ri * 17 + c * seed) % 5 === 0 || (ri < 2 && c % 4 === 0)) s.add(`${rowLetter(ri)}-${c}`);
  return s;
}

// ---------- Participants : billets, revente, remboursements ----------

export async function requestRefund(order: Order, reason: string) {
  if (!DEMO) return http<NonNullable<Order['refundRequest']>>(`/orders/${order.id}/refund`, { method: 'POST', body: JSON.stringify({ reason }) });
  await wait(400);
  const ev = db.events.find((e) => e.id === order.eventId);
  // Délai de remboursement de l'événement (sauf événement annulé)
  if (ev && ev.status !== 'cancelled' && !refundOpen(ev, Date.now(), defaultRefundDays()) && !postponeRefundOpen(ev, Date.now())) {
    const days = eventRefundDays(ev);
    throw new ApiError(409, days === 0 ? 'Cet événement n’accepte pas de remboursement (sauf annulation ou erreur de facturation).' : `La période de remboursement de cet événement est terminée (jusqu’à ${days} jour(s) avant l’événement).`, undefined, 'refund_closed');
  }
  db.refunds.unshift({
    id: uid('r'), orderId: order.id, buyer: order.buyerName, eventTitle: ev?.title ?? '', amount: order.total,
    currency: order.currency, reason, createdAt: new Date().toISOString(), status: 'pending',
  });
  return { reason, at: new Date().toISOString(), status: 'pending' as const };
}

export interface TransferResult {
  ticketId: string;
  to: string;
  newCode: string;
  /** Lien de la commande du destinataire (à lui transmettre si l'email n'est pas parti). */
  link?: string;
  emailSent?: boolean;
}
export async function transferTicket(ticketId: string, to: string, lang?: Lang): Promise<TransferResult> {
  if (!DEMO) return http<TransferResult>(`/tickets/${ticketId}/transfer`, { method: 'POST', body: JSON.stringify({ to, lang }) });
  await wait(500);
  if (!to.trim()) throw new ApiError(422, 'Destinataire manquant');
  return { ticketId, to, newCode: ticketCode() };
}

export async function listForResale(ticket: IssuedTicket, price: number) {
  if (!DEMO) return void (await http(`/tickets/${ticket.id}/resale`, { method: 'POST', body: JSON.stringify({ price }) }));
  await wait(300);
  db.resaleListings.unshift({ ...clone(ticket), status: 'resale', resalePrice: price });
}

export async function cancelResale(ticketCode_: string) {
  if (!DEMO) return void (await http(`/resale/code/${encodeURIComponent(ticketCode_)}`, { method: 'DELETE' }));
  await wait(200);
  const i = db.resaleListings.findIndex((x) => x.code === ticketCode_);
  if (i >= 0) db.resaleListings.splice(i, 1);
}

export async function listResale(eventId?: string) {
  if (!DEMO) return http<IssuedTicket[]>(`/resale${eventId ? `?eventId=${encodeURIComponent(eventId)}` : ''}`);
  await wait();
  return clone(db.resaleListings.filter((x) => !eventId || x.eventId === eventId));
}

export async function buyResale(listingId: string, buyer: { name: string; email: string }) {
  if (!DEMO) return http<IssuedTicket>(`/resale/${listingId}/buy`, { method: 'POST', body: JSON.stringify(buyer) });
  await wait(1000);
  const i = db.resaleListings.findIndex((x) => x.id === listingId);
  if (i < 0) throw new ApiError(410, 'Ce billet vient d’être vendu');
  const [l] = db.resaleListings.splice(i, 1);
  const ticket: IssuedTicket = {
    ...l, id: uid('it'), code: ticketCode(), holderName: buyer.name, holderEmail: buyer.email,
    status: 'valid', resalePrice: undefined, orderId: `o${Math.floor(3000 + Math.random() * 6000)}`,
  };
  return ticket;
}

// ---------- Compte ----------

export async function changePassword(current: string, next: string) {
  if (!DEMO) return void (await http('/auth/password', { method: 'POST', body: JSON.stringify({ current, next }) }));
  await wait(500);
  if (current.length < 1) throw new ApiError(422, 'Mot de passe actuel requis');
  if (next.length < 8) throw new ApiError(422, 'Mot de passe trop court');
}

export async function deleteAccount() {
  if (!DEMO) return void (await http('/auth/me', { method: 'DELETE' }));
  await wait(600);
}

// ---------- Codes WhatsApp (OTP) : toutes les décisions sont prises par le serveur ----------

export interface OtpSent { sent: true; expiresInSeconds: number; requestsLeft?: number; phoneMasked?: string }
const post = <T,>(path: string, body: unknown = {}) => http<T>(path, { method: 'POST', body: JSON.stringify(body) });

/** Le service WhatsApp est-il configuré côté serveur ? (jamais vrai en démonstration) */
export async function otpEnabled() {
  if (DEMO) return false;
  return http<{ enabled: boolean }>('/auth/otp/status').then((r) => r.enabled).catch(() => false);
}
export const otpRegisterSend = (phone: string) => post<OtpSent>('/auth/otp/register/send', { phone });
export const otpRegisterVerify = (phone: string, code: string) => post<{ verified: true; phone: string; proof: string }>('/auth/otp/register/verify', { phone, code });
export const otpForgotSend = (phone: string) => post<OtpSent>('/auth/otp/forgot-password/send', { phone });
export const otpForgotVerify = (phone: string, code: string) => post<{ verified: true; resetToken: string }>('/auth/otp/forgot-password/verify', { phone, code });
export const otpResetPassword = (resetToken: string, password: string) => post<{ ok: true }>('/auth/otp/reset-password', { resetToken, password });
export const otpChangeSend = () => post<OtpSent>('/auth/otp/change-password/send');
export const otpChangeVerify = (code: string) => post<{ verified: true; changeToken: string }>('/auth/otp/change-password/verify', { code });
export const otpChangeConfirm = (changeToken: string, password: string) => post<{ ok: true; token?: string }>('/auth/otp/change-password/confirm', { changeToken, password });

export async function requestPasswordReset(email: string) {
  if (!DEMO) throw new ApiError(501, 'La réinitialisation par email n’est pas encore disponible. Écrivez au support.');
  await wait(500);
  return { sentTo: email };
}

export async function resetPassword(token: string, password: string) {
  if (!DEMO) throw new ApiError(501, 'La réinitialisation par email n’est pas encore disponible. Écrivez au support.');
  await wait(500);
  if (!token) throw new ApiError(400, 'Lien invalide ou expiré');
  if (password.length < 8) throw new ApiError(422, 'Mot de passe trop court');
}

// ---------- Organisateur ----------

export async function listAttendees(eventId?: string): Promise<Attendee[]> {
  if (!DEMO) return http<Attendee[]>(`/org/attendees${eventId ? `?eventId=${encodeURIComponent(eventId)}` : ''}`);
  await wait();
  return clone(db.attendees.filter((a) => !eventId || a.eventId === eventId));
}

export async function listPromoCodes() {
  if (!DEMO) return http<PromoCode[]>('/org/promos');
  await wait(); return clone(db.promoCodes);
}
export async function savePromo(p: PromoCode) {
  if (!DEMO) return void (await http('/org/promos', { method: 'PUT', body: JSON.stringify(p) }));
  await wait(200);
  if (db.promoCodes.some((x) => x.code === p.code && x.id !== p.id)) throw new ApiError(409, 'Ce code existe déjà');
  const i = db.promoCodes.findIndex((x) => x.id === p.id);
  if (i >= 0) db.promoCodes[i] = p; else db.promoCodes.unshift(p);
}

export async function listTeam() {
  if (!DEMO) return http<TeamMember[]>('/org/team');
  await wait(); return clone(db.team);
}
export async function inviteMember(m: Omit<TeamMember, 'id' | 'status'>) {
  if (!DEMO) return http<TeamMember>('/org/team', { method: 'POST', body: JSON.stringify(m) });
  await wait(300);
  if (db.team.some((x) => x.email.toLowerCase() === m.email.toLowerCase())) throw new ApiError(409, 'Déjà membre');
  const n: TeamMember = { ...m, id: uid('m'), status: 'invited' };
  db.team.push(n);
  return n;
}
export async function updateMember(id: string, patch: Partial<TeamMember>) {
  if (!DEMO) return void (await http(`/org/team/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }));
  await wait(200);
  const m = db.team.find((x) => x.id === id);
  if (m) Object.assign(m, patch);
}
export async function removeMember(id: string) {
  if (!DEMO) return void (await http(`/org/team/${id}`, { method: 'DELETE' }));
  await wait(200);
  const i = db.team.findIndex((x) => x.id === id);
  if (i >= 0) db.team.splice(i, 1);
}

export async function listRefunds() {
  if (!DEMO) return http<RefundRequest[]>('/org/refunds');
  await wait(); return clone(db.refunds);
}
export async function decideRefund(id: string, status: RefundRequest['status']) {
  if (!DEMO) return void (await http(`/org/refunds/${id}`, { method: 'POST', body: JSON.stringify({ status }) }));
  await wait(300);
  const r = db.refunds.find((x) => x.id === id);
  if (r) r.status = status;
}

export async function listPayouts(orgId: string) {
  if (!DEMO) return http<Payout[]>(`/org/payouts${orgQ(orgId)}`);
  await wait(); return clone(db.payouts.filter((p) => p.organizerId === orgId));
}

/** Solde de l'organisateur calculé à partir des ventes, commissions, remboursements et versements. */
/** Solde de l'organisateur : ventes, commission (taux réel), remboursements et versements. */
export async function getBalance(orgId: string) {
  if (!DEMO) return http<never>(`/org/balance${orgQ(orgId)}`);
  await wait();
  const evs = db.events.filter((e) => e.organizerId === orgId);
  const rate = feeRateFor(orgId);
  const by = (cur: Currency) => {
    const gross = evs.filter((e) => e.currency === cur).reduce((a, e) => a + e.tickets.reduce((x, t) => x + t.sold * t.price, 0), 0);
    const titles = new Set(evs.filter((e) => e.currency === cur).map((e) => e.title));
    const refunded = db.refunds.filter((r) => r.status === 'approved' && r.currency === cur && titles.has(r.eventTitle)).reduce((a, r) => a + r.amount, 0);
    const paid = db.payouts.filter((p) => p.organizerId === orgId && p.currency === cur && !['scheduled', 'rejected'].includes(p.status)).reduce((a, p) => a + p.amount, 0);
    // Seule la part de la commission qui n'est pas payée par l'acheteur est déduite de l'organisateur
    const fees = Math.round(gross * (rate / 100) * ((100 - feeSettings.buyerShare) / 100) * 100) / 100;
    return { gross, fees, rate, refunded, paid, balance: Math.max(0, gross - fees - refunded - paid) };
  };
  return { HTG: by('HTG'), USD: by('USD'), buyerShare: feeSettings.buyerShare };
}

/** Délai de remboursement par défaut des événements (réglage de l'administrateur, 7 jours sinon). */
export function defaultRefundDays() {
  const n = Number(siteInfo.organizerRefundDays);
  return Number.isInteger(n) && n >= 0 && n <= 30 ? n : 7;
}
/** Délai de remboursement d'un événement (jours avant le début ; 0 = aucun remboursement). */
export const eventRefundDays = (e: { refundDays?: number }) => refundDaysOf(e, defaultRefundDays());

/** Argent versable d'un événement : seulement quand le délai de remboursement est terminé et que 40 % des billets payants sont vendus (ou à 5 jours ou moins). */
export interface PayoutEvent {
  eventId: string;
  title: string;
  currency: Currency;
  start: string;
  status: string;
  refundDays: number;
  gross: number;
  fee: number;
  refunded: number;
  paid: number;
  net: number;
  percentSold: number;
  eligible: boolean;
  reason: PayoutReason;
  availableAt: string | null;
  payable: number;
}

export async function payoutEvents(orgId: string): Promise<PayoutEvent[]> {
  if (!DEMO) return http<PayoutEvent[]>(`/org/payouts/events${orgQ(orgId)}`);
  await wait();
  const rate = feeRateFor(orgId);
  const days = defaultRefundDays();
  return db.events.filter((e) => e.organizerId === orgId && e.status !== 'draft').map((e) => {
    const gross = e.tickets.reduce((a, t) => a + t.sold * t.price, 0);
    const fee = Math.round(gross * (rate / 100) * ((100 - feeSettings.buyerShare) / 100) * 100) / 100;
    const refunded = db.refunds.filter((r) => r.status === 'approved' && r.eventTitle === e.title).reduce((a, r) => a + r.amount, 0);
    const paid = db.payouts.filter((p) => p.eventId === e.id && !['scheduled', 'rejected'].includes(p.status)).reduce((a, p) => a + p.amount, 0);
    const net = Math.max(0, Math.round((gross - fee - refunded - paid) * 100) / 100);
    const st = payoutState(e, Date.now(), days);
    return {
      eventId: e.id, title: e.title, currency: e.currency, start: e.start, status: e.status, refundDays: refundDaysOf(e, days), gross, fee, refunded, paid, net,
      percentSold: st.percentSold, eligible: st.eligible, reason: st.reason,
      availableAt: st.availableAt && Number.isFinite(st.availableAt) ? new Date(st.availableAt).toISOString() : null,
      payable: st.eligible ? net : 0,
    };
  });
}

/** Versement : 3 niveaux (identité récente, passkey/empreinte, questions de sécurité). */
export interface PayoutSecurity { recent: boolean; hasPasskey: boolean; questions: { position: number; question: string }[]; passkey: { options: unknown; challengeId: string } | null }
export const payoutSecurity = (orgId: string) => http<PayoutSecurity>(`/org/payouts/security${orgQ(orgId)}`, { method: 'POST', body: '{}' });
export interface PayoutProof { passkey: { challengeId: string; response: unknown }; answers: string[] }

export async function requestPayout(orgId: string, eventId: string, amount: number, method: Payout['method'], destination: Payout['destination'], priority = false, proof?: PayoutProof) {
  if (!DEMO) return http<Payout>(`/org/payouts${orgQ(orgId)}`, { method: 'POST', body: JSON.stringify({ eventId, amount, method, destination, priority, ...proof }) });
  await wait(500);
  const row = (await payoutEvents(orgId)).find((x) => x.eventId === eventId);
  if (!row) throw new ApiError(404, 'Événement introuvable');
  if (!row.eligible) throw new ApiError(409, 'Versement pas encore possible pour cet événement', undefined, 'payout_not_available');
  if (!(amount > 0) || amount > row.payable) throw new ApiError(422, 'Le montant dépasse l’argent versable de cet événement', undefined, 'amount_too_high');
  // La demande attend la validation de l'administration
  const p: Payout = { id: uid('py'), organizerId: orgId, eventId, eventTitle: row.title, amount, currency: row.currency, method, destination, status: 'requested', date: new Date().toISOString().slice(0, 10), reference: `VRS-${Date.now().toString(36).toUpperCase()}` };
  db.payouts.unshift(p);
  return clone(p);
}

/** Retrouver une commande sans compte grâce à la clé du lien reçu par email. */
/** Lien de parrainage (?ref=CODE) : prénom de l'ambassadeur si le code existe, sinon null. */
export async function lookupReferral(code: string): Promise<{ code: string; name: string } | null> {
  if (DEMO) {
    const a = db.ambassadors.find((x) => x.code === code);
    return a ? { code: a.code, name: a.name } : null;
  }
  return http<{ code: string; name: string }>(`/referrals/${encodeURIComponent(code)}`).catch(() => null);
}

export async function getOrderByKey(id: string, key: string) {
  const r = await http<{ order: Order; tickets: IssuedTicket[]; event: EventItem | null; claimed: boolean }>(`/orders/${encodeURIComponent(id)}?k=${encodeURIComponent(key)}`);
  if (r.event) cacheEvent(r.event);
  return r;
}
/** Rattacher une commande passée sans compte au compte connecté. */
export async function claimOrder(id: string, key: string) {
  await http(`/orders/${encodeURIComponent(id)}/claim`, { method: 'POST', body: JSON.stringify({ key }) });
}
/** Administration : un virement est arrivé, les billets deviennent valables. */
export async function confirmOrderPayment(id: string) {
  if (!DEMO) return http<{ emailSent: boolean }>(`/admin/orders/${encodeURIComponent(id)}/confirm`, { method: 'POST' });
  await wait(200);
  const o = db.platformOrders.find((x) => x.id === id);
  if (o) o.status = 'paid';
  audit('Paiement confirmé', id);
  return { emailSent: false };
}

export async function deleteOrder(id: string) {
  if (!DEMO) return void (await http(`/admin/orders/${encodeURIComponent(id)}`, { method: 'DELETE' }));
  await wait(200);
  const i = db.platformOrders.findIndex((x) => x.id === id);
  if (i >= 0) db.platformOrders.splice(i, 1);
  audit('Commande supprimée', id);
}

// ---------- Fichiers ----------

export type UploadKind = 'event_cover' | 'org_logo' | 'verification' | 'avatar';

/**
 * Envoie un fichier. Mode serveur : renvoie l'adresse du fichier stocké (/api/files/…).
 * Démo : le fichier reste dans la page sous forme d'adresse « data: ».
 */
export async function uploadFile(kind: UploadKind, blob: Blob, name: string, docType?: string): Promise<{ id: string; url: string }> {
  if (DEMO) return { id: uid('f'), url: await blobToDataUrl(blob) };
  return http<{ id: string; url: string }>('/files', { method: 'POST', body: JSON.stringify({ kind, name, docType, data: await blobToBase64(blob) }) });
}

/** Document privé (vérification) : lu avec la session, jamais par une adresse publique. */
export async function fetchPrivateFile(id: string): Promise<Blob> {
  const token = localStorage.getItem('e509.token');
  const res = await fetch(`${API_URL}/files/${encodeURIComponent(id)}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new ApiError(res.status, 'Fichier introuvable');
  return res.blob();
}

export interface OrgVerification {
  verified: boolean;
  status: 'none' | VerificationRequest['status'];
  note: string | null;
  docs: { type: 'id' | 'license' | 'bank'; name: string; uploadedAt: string }[];
}
export function orgVerification() {
  return http<OrgVerification>('/org/verification');
}

export interface OrgSales {
  week: { date: string; tickets: number; revenue: number }[];
  recent: { id: string; who: string; type: string; qty: number; amount: number }[];
}
/** Mode serveur : ventes réelles des 7 derniers jours et dernières commandes. */
export async function orgSales(orgId: string): Promise<OrgSales> {
  if (!DEMO) return http<OrgSales>(`/org/sales${orgQ(orgId)}`);
  await wait(100);
  const mine = db.platformOrders.filter((o) => o.status === 'paid' && orgOfEvent(o.eventId) === orgId);
  const week = Array.from({ length: 7 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (6 - i));
    const day = d.toISOString().slice(0, 10);
    const inDay = mine.filter((o) => o.createdAt.slice(0, 10) === day);
    return { date: day, tickets: inDay.reduce((a, o) => a + o.items.reduce((x, it) => x + it.qty, 0), 0), revenue: Math.round(inDay.reduce((a, o) => a + toHTG(o.subtotal - o.discount, o.currency), 0)) };
  });
  const recent = [...mine].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 8).map((o) => ({
    id: o.id,
    who: o.buyerName,
    type: db.events.find((e) => e.id === o.eventId)?.tickets.find((t) => t.id === o.items[0]?.ticketTypeId)?.name ?? '',
    qty: o.items.reduce((a, it) => a + it.qty, 0),
    amount: Math.round(toHTG(o.total, o.currency)),
  }));
  return { week, recent };
}

export async function listCampaigns() {
  if (!DEMO) return http<Campaign[]>('/org/campaigns');
  await wait(); return clone(db.campaigns);
}
export async function saveCampaign(c: Campaign) {
  if (!DEMO) return http<Campaign>('/org/campaigns', { method: 'PUT', body: JSON.stringify(c) });
  await wait(400);
  const i = db.campaigns.findIndex((x) => x.id === c.id);
  if (i >= 0) db.campaigns[i] = c; else db.campaigns.unshift(c);
  return clone(c);
}

export async function listAmbassadors() {
  if (!DEMO) return http<Ambassador[]>('/org/ambassadors');
  await wait(); return clone(db.ambassadors);
}
export async function saveAmbassador(a: Ambassador) {
  if (!DEMO) return void (await http('/org/ambassadors', { method: 'PUT', body: JSON.stringify(a) }));
  await wait(300);
  if (db.ambassadors.some((x) => x.code === a.code && x.id !== a.id)) throw new ApiError(409, 'Code déjà utilisé');
  const i = db.ambassadors.findIndex((x) => x.id === a.id);
  if (i >= 0) db.ambassadors[i] = a; else db.ambassadors.push(a);
}

/** Statistiques détaillées d'un événement. */
export async function eventStats(eventId: string) {
  if (!DEMO) return http<never>(`/org/events/${eventId}/stats${orgQ(db.events.find((e) => e.id === eventId)?.organizerId)}`).catch(() => null);
  await wait();
  const e = db.events.find((x) => x.id === eventId);
  if (!e) return null;
  const att = db.attendees.filter((a) => a.eventId === eventId);
  const sold = e.tickets.reduce((a, t) => a + t.sold, 0);
  // Ventes des 14 derniers jours (synthétiques, proportionnelles au total vendu)
  const daily = Array.from({ length: 14 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (13 - i));
    const w = 0.5 + Math.abs(Math.sin((i + 1) * (e.id.charCodeAt(1) % 7 + 1)));
    return { date: d.toISOString().slice(0, 10), tickets: Math.round((sold / 40) * w) };
  });
  const sources = [
    { label: 'WhatsApp', share: 0.38 }, { label: 'Instagram', share: 0.24 }, { label: 'Recherche Event509', share: 0.17 },
    { label: 'Facebook', share: 0.12 }, { label: 'Ambassadeurs', share: 0.09 },
  ];
  return clone({
    event: e,
    byType: e.tickets.map((t) => ({ id: t.id, name: t.name, sold: t.sold, quota: t.quota, revenue: t.sold * t.price })),
    daily,
    sources,
    checkins: { done: att.filter((a) => a.checkedIn).length, total: att.length },
    views: e.views,
  });
}

/** Entrées en direct d'un événement (relues toutes les quelques secondes par la page « En direct »). */
export interface LiveEntries {
  eventId: string;
  title: string;
  at: string;
  entered: number;
  total: number;
  remaining: number;
  last5: number;
  last15: number;
  /** 60 dernières minutes, une valeur par minute (la plus ancienne en premier). */
  series: { at: string; n: number }[];
  types: { id: string; name: string; entered: number; total: number }[];
  agents: { id: string | null; name: string; scans: number; last: string | null }[];
  /** Billets validés par deux scanners hors ligne (détectés à la synchronisation). */
  duplicates?: number;
  recent: { name: string; type: string; at: string; agent: string }[];
}

export async function eventLive(eventId: string): Promise<LiveEntries | null> {
  if (!DEMO) return http<LiveEntries>(`/org/events/${eventId}/live`).catch(() => null);
  const e = db.events.find((x) => x.id === eventId);
  if (!e) return null;
  const att = db.attendees.filter((a) => a.eventId === eventId);
  const inside = att.filter((a) => a.checkedIn);
  const now = Date.now();
  const series = Array.from({ length: 60 }, (_, i) => {
    const minute = new Date(Math.floor(now / 60000) * 60000 - (59 - i) * 60000);
    const n = inside.filter((a) => a.checkedInAt && Math.floor(new Date(a.checkedInAt).getTime() / 60000) * 60000 === minute.getTime()).length;
    return { at: minute.toISOString(), n };
  });
  const short = (name: string) => {
    const w = name.trim().split(/\s+/);
    return w.length > 1 ? `${w[0]} ${w[w.length - 1][0].toUpperCase()}.` : w[0];
  };
  return clone({
    eventId, title: e.title, at: new Date(now).toISOString(),
    entered: inside.length, total: att.length, remaining: att.length - inside.length,
    last5: series.slice(-5).reduce((a, x) => a + x.n, 0), last15: series.slice(-15).reduce((a, x) => a + x.n, 0),
    series,
    types: e.tickets.map((t) => ({ id: t.id, name: t.name, entered: inside.filter((a) => a.ticketType === t.name).length, total: att.filter((a) => a.ticketType === t.name).length })),
    agents: inside.length ? [{ id: 'demo', name: 'Contrôle d’entrée', scans: inside.length, last: inside[0].checkedInAt ?? null }] : [],
    recent: [...inside].sort((a, b) => (b.checkedInAt ?? '').localeCompare(a.checkedInAt ?? '')).slice(0, 10).map((a) => ({ name: short(a.name), type: a.ticketType, at: a.checkedInAt ?? '', agent: 'Contrôle d’entrée' })),
  });
}

export type TicketCheck =
  | { ok: true; attendee: Attendee }
  | { ok: false; reason: 'unknown' | 'used' | 'wrong_event' | 'inactive' | 'online_only'; attendee?: Attendee };

/** Recherche d'un billet à l'entrée, sans rien modifier : l'organisateur vérifie qui entre, puis valide. */
export async function lookupTicket(code: string, eventId?: string): Promise<TicketCheck> {
  if (!DEMO) return http<TicketCheck>('/org/checkin/lookup', { method: 'POST', body: JSON.stringify({ code, eventId }) });
  await wait(120);
  const a = db.attendees.find((x) => x.code === code);
  if (!a) return { ok: false, reason: 'unknown' };
  if (eventId && a.eventId !== eventId) return { ok: false, reason: 'wrong_event', attendee: clone(a) };
  if (a.checkedIn) return { ok: false, reason: 'used', attendee: clone(a) };
  return { ok: true, attendee: clone(a) };
}

/** Validation d'un billet à l'entrée : un billet ne peut être validé qu'une seule fois (contrôle atomique côté serveur). */
export async function verifyTicket(code: string, eventId?: string): Promise<TicketCheck> {
  if (!DEMO) return http<TicketCheck>('/org/checkin', { method: 'POST', body: JSON.stringify({ code, eventId }) });
  await wait(150);
  const a = db.attendees.find((x) => x.code === code);
  if (!a) return { ok: false, reason: 'unknown' };
  if (eventId && a.eventId !== eventId) return { ok: false, reason: 'wrong_event', attendee: clone(a) };
  if (a.checkedIn) return { ok: false, reason: 'used', attendee: clone(a) };
  a.checkedIn = true;
  a.checkedInAt = new Date().toISOString();
  return { ok: true, attendee: clone(a) };
}

// ---------- Commissions ----------

const FEES_KEY = 'e509.demo.fees';
function readLocal<T>(k: string): T | null {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
}
function writeLocal(k: string, v: unknown) {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* ignore */
  }
}
// En démo, les réglages survivent au rechargement (le backend les stockera)
const feeSettings: FeeSettings = { ...DEFAULT_FEES, ...db.platformSettings.fees, ...((DEMO && readLocal<FeeSettings>(FEES_KEY)) || {}) };

/** Réglages de frais en vigueur (lecture synchrone, utilisée au paiement). */
export function currentFeeSettings(): FeeSettings {
  return { ...feeSettings };
}
/** Taux de commission d'un organisateur : taux négocié, sinon taux par défaut. */
export function feeRateFor(_orgId?: string) {
  return feeSettings.percent;
}
export async function saveFeeSettings(next: FeeSettings) {
  if (!DEMO) return void Object.assign(feeSettings, await http<FeeSettings>('/admin/fees', { method: 'PUT', body: JSON.stringify(next) }));
  await wait(200);
  Object.assign(feeSettings, next);
  writeLocal(FEES_KEY, feeSettings);
  audit('Commission par défaut modifiée', `${next.percent} % + ${next.fixedHTG} HTG`);
}
// ---------- Documents légaux et valeurs du site ----------

const SITE_KEY = 'e509.siteInfo';
const LEGAL_KEY = 'e509.legalTexts';
const siteInfo: SiteInfo = { ...defaultSiteInfo, ...((DEMO && readLocal<Partial<SiteInfo>>(SITE_KEY)) || {}) };

/** Valeurs insérées dans les documents légaux (lecture synchrone). */
export function currentSiteInfo(): SiteInfo {
  return { ...siteInfo };
}
export type LegalOverrides = Partial<Record<LegalDoc, Partial<Record<Lang, string>>>>;

/** Textes juridiques modifiés par l'administrateur ; ce qui manque garde le texte d'origine. */
export async function getLegalOverrides(): Promise<LegalOverrides> {
  if (!DEMO) return http<LegalOverrides>('/legal');
  return readLocal<LegalOverrides>(LEGAL_KEY) ?? {};
}
/** Administrateur : modifie un document (ou le rétablit avec text = null). */
export async function saveLegalText(doc: LegalDoc, lang: Lang, text: string | null) {
  if (!DEMO) return void (await http('/admin/legal', { method: 'PUT', body: JSON.stringify({ doc, lang, text }) }));
  await wait(150);
  const cur = readLocal<LegalOverrides>(LEGAL_KEY) ?? {};
  const next: LegalOverrides = { ...cur, [doc]: { ...(cur[doc] ?? {}) } };
  if (text === null) delete next[doc]![lang];
  else next[doc]![lang] = text;
  writeLocal(LEGAL_KEY, next);
  audit(text === null ? 'Texte légal rétabli' : 'Texte légal modifié', `${doc} (${lang})`);
}
/** Administrateur : enregistre les valeurs insérées dans les documents légaux. */
export async function saveSiteInfo(next: SiteInfo) {
  if (!DEMO) return void Object.assign(siteInfo, await http<Partial<SiteInfo>>('/admin/site', { method: 'PUT', body: JSON.stringify(next) }));
  await wait(150);
  Object.assign(siteInfo, next);
  writeLocal(SITE_KEY, siteInfo);
  audit('Réglages des documents légaux modifiés', Object.keys(next).join(', '));
}

/** Taux de change en vigueur : gourdes pour 1 dollar (mis à jour automatiquement par le serveur). */
export function currentExchangeRates(): Record<DisplayCurrency, number> {
  return { ...RATES };
}

// ---------- Administration ----------

/** Auteur des actions d'administration (le backend le déduira du jeton). */
function actorName() {
  try {
    return (JSON.parse(localStorage.getItem('e509.user') ?? 'null') as AppUser | null)?.name ?? 'Admin';
  } catch {
    return 'Admin';
  }
}
function audit(action: string, target: string) {
  db.auditLog.unshift({ id: uid('al'), at: new Date().toISOString(), actor: actorName(), action, target });
}
export async function listAudit() {
  if (!DEMO) return http<AuditEntry[]>('/admin/audit');
  await wait(); return clone(db.auditLog);
}

const toHTG = (amount: number, cur: Currency) => (cur === 'USD' ? amount * USD_TO_HTG : amount);
const orgOfEvent = (eventId: string) => db.events.find((e) => e.id === eventId)?.organizerId ?? '';
const monthKey = (iso: string) => iso.slice(0, 7);

/** Utilisateur → organisation dont il fait partie (le backend le fournira). */
export function organizationOfUser(u: AppUser): string | undefined {
  if (!DEMO) return u.organizerId;
  const map: Record<string, string> = { u2: 'org1', u8: 'org1', u9: 'org1', u3: 'org2', u4: 'org3', u13: 'org4' };
  return u.role === 'organizer' ? map[u.id] : undefined;
}

/** Statistiques de la plateforme, calculées à partir des commandes. */
export async function platformStats() {
  if (!DEMO) return http<never>('/admin/stats');
  await wait();
  const now = new Date();
  const orders = db.platformOrders;
  const paid = orders.filter((o) => o.status === 'paid');
  const refunded = orders.filter((o) => o.status === 'refunded' || o.status === 'partially_refunded');
  const qty = (o: Order) => o.items.reduce((a, i) => a + i.qty, 0);

  // Six derniers mois, du plus ancien au plus récent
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
  const openDisputes = db.disputes.filter((d) => d.status !== 'resolved').length;

  const share = <K extends string>(keyOf: (o: Order) => K) => {
    const m = new Map<K, number>();
    for (const o of paid) m.set(keyOf(o), (m.get(keyOf(o)) ?? 0) + toHTG(o.subtotal, o.currency));
    const total = [...m.values()].reduce((a, b) => a + b, 0) || 1;
    return [...m.entries()].map(([label, v]) => ({ label, share: v / total })).sort((a, b) => b.share - a.share);
  };

  const verifiedOrganizers = db.organizers.filter((o) => o.verified).length;
  const metrics = { gmv, tickets: ticketsWeek, organizers: verifiedOrganizers, users: db.users.length };

  // Santé financière : taux de remboursement et litiges ouverts
  const health = refundRate > 0.08 || openDisputes > 5 ? 'critical' : refundRate > 0.05 || openDisputes > 2 ? 'watch' : 'healthy';

  return clone({
    gmv, fees, refundTotal, refundRate, ticketsWeek, health,
    feesThisMonth: monthly[5].fees,
    users: db.users.length,
    newUsersMonth: db.users.filter((u) => monthKey(u.joinedAt) === months[5]).length,
    activeEvents: db.events.filter((e) => e.status === 'published' && new Date(e.end) >= now).length,
    pendingEvents: db.events.filter((e) => e.status === 'pending').length,
    openDisputes,
    openReports: db.reports.filter((r) => r.status === 'open').length,
    pendingVerifications: db.verificationRequests.filter((v) => v.status === 'pending').length,
    pendingPayouts: db.payouts.filter((p) => p.status === 'requested').length,
    monthly,
    byCity: share((o) => db.events.find((e) => e.id === o.eventId)?.venue?.city ?? 'En ligne'),
    byMethod: share((o) => o.method),
    metrics,
    targets: db.platformTargets.map((tg) => ({ ...tg, current: metrics[tg.metric] })),
    recent: orders.slice(0, 12),
  });
}

export async function saveTarget(tg: PlatformTarget) {
  if (!DEMO) return void (await http('/admin/targets', { method: 'PUT', body: JSON.stringify(tg) }));
  await wait(200);
  const i = db.platformTargets.findIndex((x) => x.id === tg.id);
  if (i >= 0) db.platformTargets[i] = tg; else db.platformTargets.push(tg);
  audit(i >= 0 ? 'Objectif modifié' : 'Objectif créé', tg.title);
}
export async function removeTarget(id: string) {
  if (!DEMO) return void (await http(`/admin/targets/${id}`, { method: 'DELETE' }));
  await wait(200);
  const i = db.platformTargets.findIndex((x) => x.id === id);
  if (i >= 0) audit('Objectif supprimé', db.platformTargets.splice(i, 1)[0].title);
}

/** Toutes les transactions de la plateforme (filtrables). */
export async function listPlatformOrders(f: { q?: string; status?: Order['status'] | ''; method?: Order['method'] | ''; organizerId?: string } = {}) {
  if (!DEMO) return http<Order[]>(`/admin/orders?${new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][])}`);
  await wait();
  const q = f.q?.toLowerCase().trim();
  return clone(
    db.platformOrders.filter(
      (o) =>
        (!q || `${o.id} ${o.buyerName} ${o.buyerEmail}`.toLowerCase().includes(q)) &&
        (!f.status || o.status === f.status) &&
        (!f.method || o.method === f.method) &&
        (!f.organizerId || orgOfEvent(o.eventId) === f.organizerId),
    ),
  );
}

export async function listUsers() {
  if (!DEMO) return http<AppUser[]>('/admin/users');
  await wait(); return clone(db.users);
}
export async function setUserStatus(id: string, status: AppUser['status']) {
  if (!DEMO) return void (await http(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }));
  await wait(200);
  const u = db.users.find((x) => x.id === id);
  if (u) {
    u.status = status;
    audit(status === 'suspended' ? 'Utilisateur suspendu' : 'Utilisateur réactivé', u.name);
  }
}
export async function setUserRole(id: string, role: AppUser['role']) {
  if (!DEMO) return void (await http(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify({ role }) }));
  await wait(200);
  const u = db.users.find((x) => x.id === id);
  if (u) {
    u.role = role;
    if (role === 'organizer') u.teamRole = u.teamRole ?? 'admin';
    audit('Rôle modifié', `${u.name} → ${role}`);
  }
}
/** Fiche détaillée : profil, commandes, événements organisés. */
export async function getUserDetail(id: string) {
  if (!DEMO) return http<never>(`/admin/users/${id}`);
  await wait();
  const u = db.users.find((x) => x.id === id);
  if (!u) return null;
  const orgId = organizationOfUser(u);
  const orders = [...(u.id === 'u1' ? db.myOrders : []), ...db.platformOrders.filter((o) => o.buyerName === u.name)];
  return clone({
    user: u,
    organization: orgId ? db.organizers.find((o) => o.id === orgId) ?? null : null,
    orders,
    spent: orders.filter((o) => o.status === 'paid').reduce((a, o) => a + toHTG(o.total, o.currency), 0),
    events: orgId ? db.events.filter((e) => e.organizerId === orgId) : [],
  });
}

export async function listAllEvents() {
  if (!DEMO) return cacheEvents(await http<EventItem[]>('/admin/events'));
  await wait(); return clone(db.events);
}
export async function moderateEvent(id: string, status: EventItem['status'], reason?: string) {
  if (!DEMO) {
    await http(`/admin/events/${id}/moderate`, { method: 'POST', body: JSON.stringify({ status, reason }) });
    return void patchCachedEvent(id, { status });
  }
  await wait(200);
  const e = db.events.find((x) => x.id === id);
  if (!e) return;
  e.status = status;
  audit(status === 'published' ? 'Événement approuvé' : status === 'rejected' ? 'Événement refusé' : 'Événement modifié', `${e.title}${reason ? ` — ${reason}` : ''}`);
}

/** Brancher le direct d'un événement (lien ou régie) : page de l'administration, ou de l'organisateur avec son organisation. */
export async function setEventOnline(id: string, online: { platform: string; url: string; regie?: boolean }, orgId?: string) {
  if (!DEMO) return void (await http(orgId ? `/org/events/${id}/online${orgQ(orgId)}` : `/admin/events/${id}/online`, { method: 'POST', body: JSON.stringify(online) }), patchCachedEvent(id, { online }));
  await wait(200);
  const e = db.events.find((x) => x.id === id);
  if (e) e.online = online;
}

export async function listReports() {
  if (!DEMO) return http<Report[]>('/admin/reports');
  await wait(); return clone(db.reports);
}
// ---------- Avis et notes (mode serveur seulement) ----------

export interface ReviewList { average: number; count: number; items: Review[] }
export async function listReviews(eventId: string): Promise<ReviewList> {
  if (DEMO) return { average: 0, count: 0, items: [] };
  return http<ReviewList>(`/events/${encodeURIComponent(eventId)}/reviews`);
}
export async function reviewState(orderId: string, key: string) {
  if (DEMO) return { canReview: false, over: false, review: null as Review | null };
  return http<{ canReview: boolean; over: boolean; review: Review | null }>(`/reviews/state?order=${encodeURIComponent(orderId)}&k=${encodeURIComponent(key)}`);
}
export async function createReview(input: { orderId: string; key: string; rating: number; comment: string }) {
  return http<Review>('/reviews', { method: 'POST', body: JSON.stringify(input) });
}
export interface MyEventRating { canRate: boolean; hasTicket: boolean; over: boolean; rating: number; comment: string }
export const getMyEventRating = (eventId: string) => http<MyEventRating>(`/events/${encodeURIComponent(eventId)}/my-rating`);
export const rateEvent = (eventId: string, rating: number) => http<{ average: number; count: number; rating: number }>(`/events/${encodeURIComponent(eventId)}/rating`, { method: 'PUT', body: JSON.stringify({ rating }) });
export async function listOrgReviews(): Promise<(Review & { eventTitle: string })[]> {
  if (DEMO) return [];
  return http('/org/reviews');
}
export async function replyToReview(id: string, body: string) {
  await http(`/org/reviews/${encodeURIComponent(id)}/reply`, { method: 'POST', body: JSON.stringify({ body }) });
}
export async function deleteReview(id: string) {
  await http(`/admin/reviews/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function reportEvent(eventId: string, reason: Report['reason'], details: string, reporter: string) {
  if (!DEMO) return void (await http('/reports', { method: 'POST', body: JSON.stringify({ eventId, reason, details, reporter }) }));
  await wait(400);
  db.reports.unshift({ id: uid('rp'), eventId, reason, details, reporter, status: 'open', createdAt: new Date().toISOString() });
}
export async function setReportStatus(id: string, status: Report['status']) {
  if (!DEMO) return void (await http(`/admin/reports/${id}`, { method: 'POST', body: JSON.stringify({ status }) }));
  await wait(200);
  const r = db.reports.find((x) => x.id === id);
  if (!r) return;
  r.status = status;
  audit(status === 'dismissed' ? 'Signalement classé' : 'Signalement traité', db.events.find((e) => e.id === r.eventId)?.title ?? r.eventId);
}

export async function listVerificationRequests() {
  if (!DEMO) return http<VerificationRequest[]>('/admin/verifications');
  await wait(); return clone(db.verificationRequests);
}
export async function decideVerification(
  id: string, status: VerificationRequest['status'] | 'revoked' | 'reinstated', note?: string,
  checklist?: { identity: boolean; email: boolean; phone: boolean; presence: boolean },
) {
  if (!DEMO) {
    await http(`/admin/verifications/${id}`, { method: 'POST', body: JSON.stringify({ status, note, checklist }) });
    return;
  }
  await wait(300);
  const v = db.verificationRequests.find((x) => x.id === id);
  if (!v) return;
  v.status = status === 'revoked' ? 'rejected' : status === 'reinstated' ? 'approved' : status;
  v.note = note;
  const o = db.organizers.find((x) => x.id === v.organizerId);
  if (o) o.verified = v.status === 'approved';
  audit(status === 'approved' ? 'Organisateur vérifié' : status === 'docs_requested' ? 'Documents demandés' : 'Vérification mise à jour', v.name);
}

/** L'administrateur vérifie (ou retire la vérification d') une organisation directement, sans demande ni paiement. */
export async function setOrganizerVerified(organizerId: string, verified: boolean, lifetime = false) {
  if (!DEMO) return void (await http(`/admin/organizers/${organizerId}/verification`, { method: 'POST', body: JSON.stringify({ verified, lifetime }) }));
  await wait(200);
  const o = db.organizers.find((x) => x.id === organizerId);
  if (!o) return;
  o.verified = verified;
  audit(verified ? 'Organisateur vérifié directement' : 'Vérification retirée', o.name);
}

/** Nomme un compte organisateur vérifié, pour 1 an ou à vie ; son organisation est créée s'il n'en a pas. */
export async function nameOrganizer(userId: string, duration: 'year' | 'lifetime', orgName: string) {
  if (!DEMO) return void (await http(`/admin/users/${userId}/organizer`, { method: 'POST', body: JSON.stringify({ duration, orgName }) }));
  await wait(200);
  const u = db.users.find((x) => x.id === userId);
  if (!u) return;
  const orgId = organizationOfUser(u) ?? `org_${userId}`;
  let o = db.organizers.find((x) => x.id === orgId);
  if (!o) {
    o = { id: orgId, slug: orgId, name: orgName, verified: false, avatar: orgName.slice(0, 2).toUpperCase(), followers: 0, eventsCount: 0, city: u.city, country: 'HT', kind: 'individual' };
    db.organizers.push(o);
  }
  o.verified = true;
  u.organizerId = orgId;
  if (u.role === 'participant') u.role = 'organizer';
  audit(duration === 'lifetime' ? 'Organisateur nommé à vie' : 'Organisateur nommé pour 1 an', o.name);
}

export async function listDisputes() {
  if (!DEMO) return http<Dispute[]>('/admin/disputes');
  await wait(); return clone(db.disputes);
}
/** Décision sur un litige : enregistre la décision, la note et déclenche le remboursement. */
export async function resolveDispute(id: string, input: { status: Dispute['status']; decision?: Dispute['decision']; note?: string }) {
  if (!DEMO) return void (await http(`/admin/disputes/${id}/resolve`, { method: 'POST', body: JSON.stringify(input) }));
  await wait(300);
  const d = db.disputes.find((x) => x.id === id);
  if (!d) return;
  d.status = input.status;
  if (input.note) d.note = input.note;
  if (input.status === 'resolved' && input.decision) {
    d.decision = input.decision;
    d.refunded = input.decision === 'refund_full' ? d.amount : input.decision === 'refund_half' ? Math.round(d.amount / 2) : 0;
    if (d.refunded > 0) {
      db.refunds.unshift({ id: uid('r'), orderId: d.orderId, buyer: d.opener, eventTitle: d.against, amount: d.refunded, currency: d.currency, reason: `Litige ${d.id}`, createdAt: new Date().toISOString(), status: 'approved' });
      const o = db.platformOrders.find((x) => x.id === d.orderId);
      if (o) o.status = d.refunded >= d.amount ? 'refunded' : 'partially_refunded';
    }
    d.messages.push({ from: 'admin', author: 'Équipe Event509', body: input.note ?? '', at: new Date().toISOString() });
  }
  audit(input.status === 'resolved' ? 'Litige résolu' : 'Litige passé en enquête', d.orderId);
}
export async function addDisputeMessage(id: string, body: string) {
  if (!DEMO) return void (await http(`/admin/disputes/${id}/messages`, { method: 'POST', body: JSON.stringify({ body }) }));
  await wait(200);
  const d = db.disputes.find((x) => x.id === id);
  if (d) d.messages.push({ from: 'admin', author: 'Équipe Event509', body, at: new Date().toISOString() });
}

/** Versements de tous les organisateurs (validation par l'administration). */
export async function listAllPayouts() {
  if (!DEMO) return http<Payout[]>('/admin/payouts');
  await wait(); return clone(db.payouts);
}
export async function setPayoutStatus(id: string, status: Payout['status']) {
  if (!DEMO) return void (await http(`/admin/payouts/${id}`, { method: 'POST', body: JSON.stringify({ status }) }));
  await wait(300);
  const p = db.payouts.find((x) => x.id === id);
  if (!p) return;
  p.status = status;
  const org = db.organizers.find((o) => o.id === p.organizerId)?.name ?? p.organizerId;
  audit(status === 'paid' ? 'Versement payé' : status === 'processing' ? 'Versement approuvé' : 'Versement refusé', `${org} — ${p.amount} ${p.currency}`);
}

// ---------- Application Android hébergée par la plateforme ----------

export interface AppReleaseInfo { versionCode: number; versionName: string; size: number; sha256: string; date: string; minAndroid: string; file: string }
export interface HostedApp { release: AppReleaseInfo | null; hosted: boolean; fallback: AppReleaseInfo | null; chunkBytes: number; maxBytes: number }

export async function getHostedApp(): Promise<HostedApp> {
  if (DEMO) return { release: null, hosted: false, fallback: null, chunkBytes: 2_500_000, maxBytes: 80_000_000 };
  return http<HostedApp>('/admin/app');
}

export async function removeHostedApp() {
  if (DEMO) throw new ApiError(400, 'Indisponible en mode démo');
  await http('/admin/app', { method: 'DELETE' });
}

/** Lit un morceau du fichier en base64 (sans le préfixe « data: »). */
const chunkBase64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(new ApiError(0, 'Lecture du fichier impossible'));
    r.readAsDataURL(blob);
  });

/**
 * Téléverse l'APK par morceaux (une requête ordinaire est limitée à 4,5 Mo) puis le publie : le serveur lit la version dans le fichier,
 * remplace l'ancienne et, si demandé, prévient les utilisateurs. Chaque morceau est retenté 3 fois (réseau mobile instable).
 */
export async function uploadApk(file: File, announce: boolean, onProgress: (done: number) => void): Promise<{ release: AppReleaseInfo; notified: number }> {
  if (DEMO) throw new ApiError(400, 'Indisponible en mode démo');
  const { uploadId, chunkBytes } = await http<{ uploadId: string; chunkBytes: number }>('/admin/app/upload/start', { method: 'POST', body: '{}' });
  const count = Math.max(1, Math.ceil(file.size / chunkBytes));
  for (let i = 0; i < count; i++) {
    const data = await chunkBase64(file.slice(i * chunkBytes, (i + 1) * chunkBytes));
    for (let attempt = 1; ; attempt++) {
      try {
        await http('/admin/app/upload/chunk', { method: 'POST', body: JSON.stringify({ uploadId, index: i, data }) });
        break;
      } catch (e) {
        if (attempt >= 3 || (e instanceof ApiError && e.status >= 400 && e.status < 500)) throw e;
        await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
    onProgress((i + 1) / count);
  }
  return http('/admin/app/upload/finish', { method: 'POST', body: JSON.stringify({ uploadId, chunks: count, announce }) });
}

/** Boîte de notifications du compte connecté (rappels, réponses, alertes). */
export const fetchInbox = () => http<{ unread: number; items: import('@/types').NotificationItem[] }>('/me/inbox');
export const markInboxRead = (id?: string) => http<{ ok: boolean }>('/me/inbox/read', { method: 'POST', body: JSON.stringify({ id }) });

/** Invitations par billets groupés : un lien par billet, offert à un ami qui reçoit son propre billet (nouveau QR). */
export const inviteTicket = (ticketId: string) => http<{ token: string; url: string; expiresInDays: number }>(`/tickets/${encodeURIComponent(ticketId)}/invite`, { method: 'POST', body: '{}' });
export interface InvitePreview { valid: boolean; reason?: string; inviter?: string; ticketName?: string; event?: { id: string; slug: string; title: string; start: string } }
export const peekInvite = (token: string) => http<InvitePreview>(`/invites/${encodeURIComponent(token)}`);
export const acceptInvite = (token: string) => http<{ ticketId: string; code: string; eventSlug: string; orderLink: string }>(`/invites/${encodeURIComponent(token)}/accept`, { method: 'POST', body: '{}' });

/** Contrôle sans connexion : option de l'événement, clé en cours (rotation) et limite de conservation de la copie locale. */
export const getOfflineInfo = async (eventId: string) => (DEMO ? { enabled: true, epoch: 1, expiresAt: '' } : http<{ enabled: boolean; epoch: number; expiresAt: string }>(`/org/checkin/offline?eventId=${encodeURIComponent(eventId)}`));
/** Rotation : change la clé ; les téléphones de l'équipe effacent leur copie de la liste au prochain contact. */
export const rotateOfflineKey = (eventId: string) => http<{ epoch: number }>(`/org/events/${encodeURIComponent(eventId)}/offline/rotate`, { method: 'POST', body: '{}' });
export interface SyncResult { code: string; result: 'accepted' | 'duplicate' | 'unknown' | 'invalid' | 'inactive' | 'wrong_event'; firstAt?: string; firstBy?: string; reason?: string }
/** Envoi des entrées validées hors ligne : chaque scan est rejoué à l'heure où il a eu lieu ; les doublons sont signalés. */
export const syncScans = async (scans: { code: string; at: string; eventId: string }[], epoch: number) => {
  if (DEMO) {
    const results: SyncResult[] = [];
    for (const s of scans) results.push({ code: s.code, result: (await verifyTicket(s.code, s.eventId)).ok ? 'accepted' : 'duplicate' });
    return { results, accepted: results.filter((r) => r.result === 'accepted').length, duplicates: results.filter((r) => r.result === 'duplicate').length, refused: 0 };
  }
  return http<{ results: SyncResult[]; accepted: number; duplicates: number; refused: number }>('/org/checkin/sync', { method: 'POST', body: JSON.stringify({ scans, epoch }) });
};
