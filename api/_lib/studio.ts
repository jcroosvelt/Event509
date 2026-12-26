import { createHmac } from 'node:crypto';
import { regieAvailable } from './regie.js';

/**
 * Studio navigateur : filmer depuis le site avec un téléphone. Un navigateur ne sait pas envoyer de RTMP : il publie sa caméra
 * dans un salon LiveKit (WebRTC), et LiveKit la pousse vers la régie (Mux). Les spectateurs ne passent jamais par LiveKit.
 * Module désactivé tant que LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET et la régie ne sont pas réglés.
 * Aucun appel, aucune réunion, aucun enregistrement côté LiveKit. Les clés ne quittent jamais le serveur.
 */
const config = () => {
  const url = process.env.LIVEKIT_URL, key = process.env.LIVEKIT_API_KEY, secret = process.env.LIVEKIT_API_SECRET;
  return url && key && secret ? { url: url.replace(/\/+$/, ''), key, secret } : null;
};
export const studioAvailable = () => config() !== null && regieAvailable();

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
function token(video: Record<string, unknown>, identity: string, seconds: number) {
  const c = config()!;
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: c.key, sub: identity, nbf: now - 10, exp: now + seconds, video })}`;
  return `${head}.${createHmac('sha256', c.secret).update(head).digest('base64url')}`;
}

/** Jeton court pour la personne qui filme : ce salon seulement, caméra et micro, sans écouter ni écrire. */
export const cameraAccess = (room: string, identity: string) => ({
  url: config()!.url,
  token: token({ room, roomJoin: true, canPublish: true, canSubscribe: false, canPublishData: false, canPublishSources: ['camera', 'microphone'] }, identity, 600),
});

async function egress<T>(method: string, body: unknown): Promise<T> {
  const res = await fetch(`${config()!.url.replace(/^ws/, 'http')}/twirp/livekit.Egress/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token({ roomRecord: true }, 'event509-serveur', 60)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => null)) as (T & { msg?: string }) | null;
  if (!res.ok || !data) throw new Error(`LiveKit ${method} : ${res.status} ${data?.msg ?? ''}`);
  return data;
}

/** Arrête tout envoi en cours depuis ce salon (les minutes d'envoi sont comptées par LiveKit). */
export async function stopRelay(room: string) {
  const list = await egress<{ items?: { egress_id?: string; egressId?: string }[] }>('ListEgress', { room_name: room, active: true });
  for (const item of list.items ?? []) await egress('StopEgress', { egress_id: item.egress_id ?? item.egressId });
}

export async function startRelay(room: string, identity: string, to: { url: string; streamKey: string }, portrait: boolean) {
  // Un seul envoi à la fois par événement : deux flux sur la même clé se couperaient l'un l'autre
  await stopRelay(room);
  await egress('StartParticipantEgress', {
    room_name: room, identity,
    preset: portrait ? 'PORTRAIT_H264_720P_30' : 'H264_720P_30',
    stream_outputs: [{ protocol: 'RTMP', urls: [`${to.url}/${to.streamKey}`] }],
  });
}
