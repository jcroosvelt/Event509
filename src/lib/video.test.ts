import { describe, expect, it } from 'vitest';
import { parseVideo, ticketAccess } from './video';
import { shieldedYouTube } from './video';
import type { EventItem, TicketType } from '@/types';

describe('source vidéo du direct', () => {
  it.each([
    ['https://www.youtube.com/watch?v=abcdefghijk', 'youtube-nocookie.com/embed/abcdefghijk'],
    ['https://youtube.com/live/abcdefghijk?feature=share', 'embed/abcdefghijk'],
    ['https://youtu.be/abcdefghijk', 'embed/abcdefghijk'],
    ['https://vimeo.com/event/12345', 'vimeo.com/event/12345/embed'],
    ['https://vimeo.com/98765/abcdef1234', 'player.vimeo.com/video/98765?autoplay=1&h=abcdef1234'],
    ['https://www.facebook.com/page/videos/123', 'plugins/video.php?href=https%3A%2F%2Fwww.facebook.com'],
    ['https://www.twitch.tv/chaine', 'channel=chaine&parent=event509.test'],
  ])('%s est intégré', (raw, part) => {
    const v = parseVideo(raw, 'event509.test');
    expect(v?.kind).toBe('embed');
    expect(v?.url).toContain(part);
  });
  it('flux et fichiers passent par notre lecteur, le reste reste un lien, les adresses non https sont refusées', () => {
    expect(parseVideo('https://cdn.test/a/live.m3u8?token=1')).toEqual({ kind: 'hls', url: 'https://cdn.test/a/live.m3u8?token=1' });
    expect(parseVideo('https://customer-x.cloudflarestream.com/abc/watch')).toEqual({ kind: 'hls', url: 'https://customer-x.cloudflarestream.com/abc/manifest/video.m3u8' });
    expect(parseVideo('https://cdn.test/a.mp4')?.kind).toBe('file');
    expect(parseVideo('https://zoom.us/j/123')?.kind).toBe('external');
    expect(parseVideo('https://youtube.com/@chaine')?.kind).toBe('external');
    for (const bad of ['http://cdn.test/a.m3u8', 'javascript:alert(1)', 'nimporte']) expect(parseVideo(bad)).toBeNull();
  });
  it('accès d’un billet', () => {
    const ev = (o: object) => ({ venue: {}, online: {}, ...o }) as EventItem;
    const t = (access?: string) => ({ access }) as TicketType;
    expect(ticketAccess(ev({}), t())).toBe('both');
    expect(ticketAccess(ev({}), t('online'))).toBe('online');
    expect(ticketAccess(ev({ venue: null }), t('venue'))).toBe('online');
    expect(ticketAccess(ev({ online: null }), t('both'))).toBe('venue');
  });
});

describe('lien non copiable', () => {
  it('retire les boutons de YouTube, y compris « Partager » et le plein écran', () => {
    const u = new URL(shieldedYouTube('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1', 'https://exemple.test'));
    expect([u.searchParams.get('controls'), u.searchParams.get('fs'), u.searchParams.get('disablekb'), u.searchParams.get('enablejsapi')]).toEqual(['0', '0', '1', '1']);
  });
});
