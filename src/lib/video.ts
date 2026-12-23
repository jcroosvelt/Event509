import type { EventItem, TicketType } from '@/types';

/** D'où vient la vidéo du direct, et comment l'afficher : lecteur EVENT509 (flux HLS ou fichier), lecteur intégré du service, ou lien externe. */
export type VideoSource =
  | { kind: 'hls' | 'file'; url: string }
  | { kind: 'embed'; url: string; provider: string }
  | { kind: 'external'; url: string };

export function parseVideo(raw: string, host = typeof window === 'undefined' ? '' : window.location.hostname): VideoSource | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const h = u.hostname.replace(/^(www|m)\./, '');
  const parts = u.pathname.split('/').filter(Boolean);
  if (/\.m3u8$/i.test(u.pathname)) return { kind: 'hls', url: u.href };
  if (/\.(mp4|webm|m4v)$/i.test(u.pathname)) return { kind: 'file', url: u.href };
  // Cloudflare Stream : l'adresse de partage mène au flux, lu par notre lecteur
  if ((h.endsWith('.cloudflarestream.com') || h === 'videodelivery.net') && parts[0]) return { kind: 'hls', url: `${u.origin}/${parts[0]}/manifest/video.m3u8` };
  if (h === 'youtu.be' || h === 'youtube.com' || h === 'youtube-nocookie.com') {
    const id = h === 'youtu.be' ? parts[0] : u.searchParams.get('v') ?? (['live', 'embed', 'shorts'].includes(parts[0] ?? '') ? parts[1] : undefined);
    if (id && /^[\w-]{11}$/.test(id)) return { kind: 'embed', provider: 'YouTube', url: `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&playsinline=1&rel=0` };
  }
  if (h === 'vimeo.com' || h === 'player.vimeo.com') {
    if (parts[0] === 'event' && /^\d+$/.test(parts[1] ?? '')) return { kind: 'embed', provider: 'Vimeo', url: `https://vimeo.com/event/${parts[1]}/embed?autoplay=1` };
    const i = parts.findIndex((p) => /^\d+$/.test(p));
    // Vidéo privée : vimeo.com/<id>/<clé>
    const key = u.searchParams.get('h') ?? (i >= 0 && /^[0-9a-f]{6,}$/.test(parts[i + 1] ?? '') ? parts[i + 1] : null);
    if (i >= 0) return { kind: 'embed', provider: 'Vimeo', url: `https://player.vimeo.com/video/${parts[i]}?autoplay=1${key ? `&h=${key}` : ''}` };
  }
  if (h === 'facebook.com' && parts.length > 1) return { kind: 'embed', provider: 'Facebook', url: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(u.href)}&show_text=false&autoplay=true` };
  if (h === 'twitch.tv' && /^\w+$/.test(parts[0] ?? '') && parts.length === 1) return { kind: 'embed', provider: 'Twitch', url: `https://player.twitch.tv/?channel=${parts[0]}&parent=${host}` };
  return { kind: 'external', url: u.href };
}

/** Lecteur YouTube sans ses boutons (partage, titre, « Regarder sur YouTube ») : EVENT509 le couvre et le commande lui-même. */
export function shieldedYouTube(url: string, origin: string): string {
  const u = new URL(url);
  for (const [k, v] of Object.entries({ controls: '0', disablekb: '1', fs: '0', enablejsapi: '1', origin })) u.searchParams.set(k, v);
  return u.href;
}

/** Ce que donne un billet : sur place, en ligne, ou les deux (même règle que le serveur, voir api/_lib/stream.ts). */
export function ticketAccess(ev: EventItem, tt?: TicketType): 'venue' | 'online' | 'both' {
  if (!ev.online) return 'venue';
  if (!ev.venue) return 'online';
  return tt?.access ?? 'both';
}

export const accessLabel = { venue: 'Sur place', online: 'En ligne', both: 'Sur place + en ligne' } as const;

/** Page du direct : toujours ouverte par un chargement complet (elle a sa propre politique de sécurité), jamais par le routeur. */
export const livePath = (slug: string) => `/direct/${encodeURIComponent(slug)}`;
