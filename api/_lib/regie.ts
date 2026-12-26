import { createPrivateKey, sign } from 'node:crypto';
import { db, one } from './db.js';

/**
 * Régie : réception du flux de la caméra du téléphone, d'OBS, vMix ou d'un encodeur (RTMPS ou SRT) et lecture dans le lecteur EVENT509.
 * Vercel ne peut pas recevoir de vidéo : ce travail est confié à Mux. Inactif tant que MUX_TOKEN_ID et MUX_TOKEN_SECRET
 * ne sont pas réglées dans Vercel. MUX_TEST_MODE=1 : directs d'essai gratuits de Mux (filigrane, 5 minutes).
 * La clé de diffusion n'est jamais enregistrée chez nous : elle est relue chez le service à la demande de l'équipe.
 * La vidéo n'est lisible qu'avec un lien signé à durée limitée.
 */
const config = () => {
  const id = process.env.MUX_TOKEN_ID, secret = process.env.MUX_TOKEN_SECRET;
  return id && secret ? { id, secret, test: process.env.MUX_TEST_MODE === '1' } : null;
};
export const regieAvailable = () => config() !== null;

interface LiveStream { id: string; stream_key: string; srt_passphrase?: string; status: 'active' | 'idle' | 'disabled'; test?: boolean; playback_ids?: { id: string; policy: string }[]; recent_asset_ids?: string[] }
interface Asset { status?: string; playback_ids?: { id: string; policy: string }[] }

class MuxError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const c = config();
  if (!c) throw new Error('régie non configurée');
  const res = await fetch(`https://api.mux.com${path}`, {
    method,
    headers: { Authorization: `Basic ${Buffer.from(`${c.id}:${c.secret}`).toString('base64')}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => null)) as { data?: T; error?: { messages?: string[] } } | null;
  if (!res.ok || !data?.data) throw new MuxError(`Mux ${method} ${path} : ${res.status} ${data?.error?.messages?.join(' ') ?? ''}`, res.status);
  return data.data;
}

const live = (id: string) => api<LiveStream>(`/video/v1/live-streams/${encodeURIComponent(id)}`);
const signed = (x: { playback_ids?: { id: string; policy: string }[] }) => x.playback_ids?.find((p) => p.policy === 'signed')?.id ?? null;

export const createInput = async (name: string) =>
  (await api<LiveStream>('/video/v1/live-streams', 'POST', {
    playback_policies: ['signed'],
    new_asset_settings: { playback_policies: ['signed'], video_quality: 'plus' },
    // Le téléphone qui perd le réseau a une minute pour revenir sans couper le direct
    latency_mode: 'reduced', reconnect_window: 60,
    passthrough: name,
    ...(config()?.test ? { test: true } : {}),
  })).id;

/** Une entrée d'essai s'arrête après 5 minutes : elle est à remplacer, comme une entrée effacée ou d'essai après le passage au payant. */
export async function inputUsable(id: string) {
  try {
    const s = await live(id);
    return s.status !== 'disabled' && !!s.test === !!config()?.test;
  } catch (e) {
    if (e instanceof MuxError && e.status === 404) return false;
    throw e;
  }
}

const ingestOf = (s: LiveStream) => ({
  rtmps: { url: 'rtmps://global-live.mux.com:443/app', streamKey: s.stream_key },
  ...(s.srt_passphrase ? { srt: { url: 'srt://global-live.mux.com:6001', streamId: s.stream_key, passphrase: s.srt_passphrase } } : {}),
});
export const getInput = async (id: string) => ingestOf(await live(id));
export const rotateInput = async (id: string) => ingestOf(await api<LiveStream>(`/video/v1/live-streams/${encodeURIComponent(id)}/reset-stream-key`, 'POST'));
/** Le service reçoit-il une image en ce moment ? */
export const hasSignal = async (id: string) => (await live(id)).status === 'active';

/** L'identifiant de lecture d'une entrée ne change pas : une demande par serveur suffit, même avec beaucoup de spectateurs. */
const playbackIds = new Map<string, string>();
export async function livePlayback(id: string) {
  const known = playbackIds.get(id);
  if (known) return known;
  const found = signed(await live(id));
  if (found) playbackIds.set(id, found);
  return found;
}
/** Dernier enregistrement terminé (rediffusion). */
export async function lastRecording(id: string) {
  for (const asset of [...((await live(id)).recent_asset_ids ?? [])].reverse().slice(0, 3)) {
    const a = await api<Asset>(`/video/v1/assets/${encodeURIComponent(asset)}`);
    if (a.status === 'ready') return signed(a);
  }
  return null;
}

let keyCache: { account: string; id: string; jwk: string } | null = null;
/** Clé de signature des liens de lecture : créée une fois auprès du service, puis conservée dans la base. */
async function signingKey() {
  const account = config()!.id;
  if (keyCache?.account === account) return keyCache;
  const saved = () => one<{ id: string; jwk: string }>(`select id, jwk from stream_keys where account = $1`, [account]);
  let k = await saved();
  if (!k) {
    const made = await api<{ id: string; private_key: string }>('/system/v1/signing-keys', 'POST');
    // La colonne « jwk » contient ici la clé privée donnée par Mux (PEM en base64)
    await db().query(`insert into stream_keys (account, id, jwk) values ($1,$2,$3) on conflict (account) do nothing`, [account, made.id, made.private_key]);
    k = (await saved())!;
  }
  return (keyCache = { account, ...k });
}

const BUCKET = 6 * 3600;
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
/** Lien de lecture HLS signé, valable de 6 à 12 h. Le même lien est rendu pendant 6 h : le lecteur ne redémarre pas. */
export async function playbackUrl(playbackId: string) {
  const { id, jwk } = await signingKey();
  const exp = (Math.floor(Date.now() / 1000 / BUCKET) + 2) * BUCKET;
  const head = `${b64({ alg: 'RS256', typ: 'JWT', kid: id })}.${b64({ sub: playbackId, aud: 'v', exp, kid: id })}`;
  const key = createPrivateKey(Buffer.from(jwk, 'base64').toString('utf8'));
  return `https://stream.mux.com/${playbackId}.m3u8?token=${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
}
