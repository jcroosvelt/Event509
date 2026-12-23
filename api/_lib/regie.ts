import { createPrivateKey, sign } from 'node:crypto';
import { db, one } from './db.js';

/**
 * Régie : réception d'un flux envoyé par OBS, vMix ou un encodeur (RTMPS ou SRT) et lecture dans le lecteur EVENT509.
 * Vercel ne peut pas recevoir de vidéo : ce travail est confié à Cloudflare Stream (payant). Inactif tant que les trois
 * variables CLOUDFLARE_STREAM_* ne sont pas réglées dans Vercel. La clé de diffusion n'est jamais enregistrée chez nous :
 * elle est relue chez le service à la demande de l'équipe. La vidéo n'est lisible qu'avec un lien signé à durée limitée.
 */
const config = () => {
  const account = process.env.CLOUDFLARE_STREAM_ACCOUNT_ID, token = process.env.CLOUDFLARE_STREAM_API_TOKEN, code = process.env.CLOUDFLARE_STREAM_CUSTOMER_CODE;
  return account && token && code && /^[\w-]+$/.test(account) && /^[a-z0-9]+$/i.test(code) ? { account, token, code } : null;
};
export const regieAvailable = () => config() !== null;

interface LiveInput { uid: string; rtmps: { url: string; streamKey: string }; srt?: { url: string; streamId: string; passphrase: string } }
interface Video { uid: string; status?: { state?: string } }

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const c = config();
  if (!c) throw new Error('régie non configurée');
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${c.account}/stream${path}`, {
    method,
    headers: { Authorization: `Bearer ${c.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => null)) as { success?: boolean; result?: T } | null;
  if (!res.ok || !data?.success) throw new Error(`Cloudflare Stream ${method} ${path} : ${res.status}`);
  return data.result as T;
}

export const createInput = async (name: string) =>
  (await api<LiveInput>('/live_inputs', 'POST', { meta: { name }, recording: { mode: 'automatic', requireSignedURLs: true } })).uid;
export const getInput = (uid: string) => api<LiveInput>(`/live_inputs/${uid}`);
export const rotateInput = (uid: string) => api<LiveInput>(`/live_inputs/${uid}/rotate_keys`, 'POST');
const videos = (uid: string) => api<Video[]>(`/live_inputs/${uid}/videos`);
/** Le service reçoit-il une image en ce moment ? */
export const hasSignal = async (uid: string) => (await videos(uid)).some((v) => v.status?.state === 'live-inprogress');
/** Dernier enregistrement terminé (rediffusion). */
export const lastRecording = async (uid: string) => (await videos(uid)).find((v) => v.status?.state === 'ready')?.uid ?? null;

let keyCache: { account: string; id: string; jwk: string } | null = null;
/** Clé de signature des liens de lecture : créée une fois auprès du service, puis conservée dans la base. */
async function signingKey() {
  const account = config()!.account;
  if (keyCache?.account === account) return keyCache;
  const saved = () => one<{ id: string; jwk: string }>(`select id, jwk from stream_keys where account = $1`, [account]);
  let k = await saved();
  if (!k) {
    const made = await api<{ id: string; jwk: string }>('/keys', 'POST');
    await db().query(`insert into stream_keys (account, id, jwk) values ($1,$2,$3) on conflict (account) do nothing`, [account, made.id, made.jwk]);
    k = (await saved())!;
  }
  return (keyCache = { account, ...k });
}

const BUCKET = 6 * 3600;
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
/** Lien de lecture HLS signé, valable de 6 à 12 h. Le même lien est rendu pendant 6 h : le lecteur ne redémarre pas. */
export async function playbackUrl(uid: string) {
  const { id, jwk } = await signingKey();
  const exp = (Math.floor(Date.now() / 1000 / BUCKET) + 2) * BUCKET;
  const head = `${b64({ alg: 'RS256', kid: id })}.${b64({ sub: uid, kid: id, exp })}`;
  const key = createPrivateKey({ key: JSON.parse(Buffer.from(jwk, 'base64').toString('utf8')), format: 'jwk' });
  return `https://customer-${config()!.code}.cloudflarestream.com/${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}/manifest/video.m3u8`;
}
