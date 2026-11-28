import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * QR code dynamique : le code du billet est renouvelé toutes les 30 secondes et signé.
 * Contenu du QR : « E5.<code>.<créneau>.<signature> » où créneau = secondes / 30 et signature = HMAC-SHA256(clé du billet, « code.créneau »), 10 octets.
 *  - clé de l'événement   = HMAC(secret du serveur, « qr-event:<événement> »)   : remise seulement au personnel de contrôle (hors ligne)
 *  - clé du billet        = HMAC(clé de l'événement, « qr-ticket:<code> »)      : remise seulement à la personne qui détient le billet
 * Une capture d'écran cesse de fonctionner après ~2 minutes ; le contrôle vérifie la signature et l'heure, puis le billet comme avant (une seule entrée).
 */
export const QR_STEP = 30;
export const QR_TOLERANCE_SLOTS = 4; // ±2 minutes (horloges des téléphones qui ne sont pas exactement à l'heure)

const secret = () => {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new Error('JWT_SECRET manquant');
  return s;
};
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();

export const eventQrKey = (eventId: string) => hmac(secret(), `qr-event:${eventId}`);
export const ticketQrKey = (eventId: string, code: string) => hmac(eventQrKey(eventId), `qr-ticket:${code}`);

export const slotOf = (ms: number) => Math.floor(ms / 1000 / QR_STEP);
const sign = (key: Buffer, code: string, slot: number) => hmac(key, `${code}.${slot}`).subarray(0, 10).toString('base64url');

/** Contenu du QR d'un billet à un instant donné. */
export const qrPayload = (key: Buffer, code: string, nowMs: number) => `E5.${code}.${slotOf(nowMs)}.${sign(key, code, slotOf(nowMs))}`;

export interface ParsedQr { code: string; slot: number; sig: string }
/** « E5.<code>.<créneau>.<signature> » → éléments, ou null (code simple ou texte quelconque). */
export function parseQr(text: string): ParsedQr | null {
  const m = /^E5\.([A-Z0-9-]{4,40})\.(\d{1,10})\.([A-Za-z0-9_-]{10,20})$/.exec(text.trim());
  return m ? { code: m[1]!, slot: Number(m[2]), sig: m[3]! } : null;
}

/** Signature exacte et créneau proche de l'instant du scan (instant réel, ou celui du scan hors ligne). */
export function verifyQr(eventKey: Buffer, p: ParsedQr, atMs: number): 'ok' | 'bad' | 'expired' {
  const key = hmac(eventKey, `qr-ticket:${p.code}`);
  const want = Buffer.from(sign(key, p.code, p.slot));
  const got = Buffer.from(p.sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return 'bad';
  return Math.abs(p.slot - slotOf(atMs)) <= QR_TOLERANCE_SLOTS ? 'ok' : 'expired';
}
