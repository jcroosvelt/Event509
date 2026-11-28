import { useEffect, useState } from 'react';

/**
 * QR dynamique (même format que le serveur, voir api/_lib/qr.ts) : « E5.<code>.<créneau>.<signature> ».
 * Le créneau change toutes les 30 secondes ; la signature est un HMAC-SHA256 calculé avec la clé du billet,
 * donc une capture d'écran cesse de fonctionner après quelques minutes. Tout se calcule sur l'appareil, sans réseau.
 */
export const QR_STEP = 30;
export const QR_TOLERANCE_SLOTS = 4;

const enc = new TextEncoder();
const HMAC_ALG = JSON.parse('{"name":"HMAC","hash":"SHA-256"}') as HmacImportParams;
const fromB64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const toB64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hmac = async (key: Uint8Array | ArrayBuffer, data: string) => {
  const k = await crypto.subtle.importKey('raw', key as BufferSource, HMAC_ALG, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
};
export const slotOf = (ms: number) => Math.floor(ms / 1000 / QR_STEP);
const sig = async (ticketKey: Uint8Array | ArrayBuffer, code: string, slot: number) => toB64((await hmac(ticketKey, `${code}.${slot}`)).slice(0, 10));

/** Contenu du QR d'un billet (clé du billet reçue du serveur, jamais le secret du serveur). */
export async function qrPayload(ticketKeyB64: string, code: string, nowMs = Date.now()): Promise<string> {
  const slot = slotOf(nowMs);
  return `E5.${code}.${slot}.${await sig(fromB64(ticketKeyB64), code, slot)}`;
}

export interface ParsedQr { code: string; slot: number; sig: string }
export function parseQr(text: string): ParsedQr | null {
  const m = /^E5\.([A-Z0-9-]{4,40})\.(\d{1,10})\.([A-Za-z0-9_-]{10,20})$/.exec(text.trim());
  return m ? { code: m[1]!, slot: Number(m[2]), sig: m[3]! } : null;
}

/** Contrôle hors ligne avec la clé de l'événement (remise au personnel de contrôle seulement). */
export async function verifyQr(eventKeyB64: string, p: ParsedQr, atMs = Date.now()): Promise<'ok' | 'bad' | 'expired'> {
  const ticketKey = await hmac(fromB64(eventKeyB64), `qr-ticket:${p.code}`);
  const want = await sig(ticketKey, p.code, p.slot);
  if (want.length !== p.sig.length || want !== p.sig) return 'bad';
  return Math.abs(p.slot - slotOf(atMs)) <= QR_TOLERANCE_SLOTS ? 'ok' : 'expired';
}

/** Contenu à afficher dans le QR du billet : dynamique (renouvelé toutes les 30 s) si le billet a une clé, sinon simple code. */
export function useQrValue(code: string, qrKey?: string, fallback?: string) {
  const [value, setValue] = useState(fallback ?? code);
  const [left, setLeft] = useState(QR_STEP);
  useEffect(() => {
    if (!qrKey) { setValue(fallback ?? code); return; }
    let alive = true;
    const tick = async () => {
      const now = Date.now();
      setLeft(QR_STEP - Math.floor((now / 1000) % QR_STEP));
      try {
        const v = await qrPayload(qrKey, code, now);
        if (alive) setValue(v);
      } catch { /* WebCrypto indisponible : on garde la valeur précédente */ }
    };
    void tick();
    const i = window.setInterval(() => void tick(), 1000);
    return () => { alive = false; window.clearInterval(i); };
  }, [code, qrKey, fallback]);
  return { value, left, dynamic: !!qrKey };
}
