import { DEMO, http } from './api';
import { demoStream } from './streamDemo';

export type StreamStatus = 'upcoming' | 'live' | 'ended';
export interface StreamState {
  status: StreamStatus; open: boolean; startsIn: number; viewers: number; canWatch: boolean; replay: boolean; onlineTicketIds: string[];
  chatOn?: boolean; slow?: number; pinned?: string | null; reactions?: Record<string, number>; team?: boolean; manage?: boolean; platform?: string;
  url?: string; /** Zoom : à regarder dans l'application, l'adresse n'est pas donnée au navigateur. */ appOnly?: boolean; regie?: boolean; /** Filmer depuis le navigateur est activé. */ studio?: boolean; peak?: number; state?: 'live' | 'ended' | null;
}
export interface LiveMessage { id: number; name: string; avatarUrl?: string; body: string; staff: boolean; at: string; mine: boolean }
export interface Pulse { status: StreamStatus; open: boolean; viewers: number; chatOn: boolean; slow: number; pinned: string | null; reactions: Record<string, number>; messages: LiveMessage[]; removed: number[]; next: number }
export interface StreamControl { state?: 'live' | 'ended' | 'auto'; chatOn?: boolean; slow?: number; replay?: boolean; pinned?: string }

/** Réglages à saisir dans OBS, vMix ou l'encodeur. */
export interface Ingest { rtmps: { url: string; key: string }; srt?: { url: string; streamId: string; passphrase: string }; signal: boolean }

export const REACTIONS = ['❤️', '🔥', '👏', '😂', '🎉'];

const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });
const path = (id: string) => `/events/${encodeURIComponent(id)}/stream`;

export interface StreamApi {
  get(id: string): Promise<StreamState>;
  pulse(id: string, device: string, after: number): Promise<Pulse>;
  leave(id: string, device: string): void;
  say(id: string, body: string): Promise<LiveMessage>;
  unsay(id: string, mid: number, ban?: boolean): Promise<void>;
  react(id: string, emoji: string): Promise<{ reactions: Record<string, number> }>;
  control(id: string, c: StreamControl): Promise<StreamState>;
  ingest(id: string, rotate?: boolean): Promise<Ingest>;
  regieAvailable(): Promise<boolean>;
  studio(id: string): Promise<{ url: string; token: string }>;
  studioRelay(id: string, on: boolean, portrait?: boolean): Promise<void>;
}

/** Direct en ligne ; en démonstration (aucun serveur), un faux direct permet d'essayer le lecteur et le chat. */
export const stream: StreamApi = DEMO ? demoStream : {
  get: (id) => http<StreamState>(path(id)),
  pulse: (id, device, after) => http<Pulse>(`${path(id)}/pulse`, post({ device, after })),
  // Envoyé pendant la fermeture de la page : « keepalive » laisse partir la requête
  leave: (id, device) => void http(`${path(id)}/leave`, { ...post({ device }), keepalive: true }).catch(() => {}),
  say: (id, body) => http<LiveMessage>(`${path(id)}/chat`, post({ body })),
  unsay: (id, mid, ban) => http<void>(`${path(id)}/chat/${mid}${ban ? '?ban=1' : ''}`, { method: 'DELETE' }),
  react: (id, emoji) => http(`${path(id)}/react`, post({ emoji })),
  control: (id, c) => http<StreamState>(`${path(id)}/control`, post(c)),
  ingest: (id, rotate) => http<Ingest>(`${path(id)}/ingest`, rotate ? post({}) : {}),
  regieAvailable: () => http<{ available: boolean }>('/stream/regie').then((r) => r.available),
  studio: (id) => http<{ url: string; token: string }>(`${path(id)}/studio`, post({})),
  studioRelay: (id, on, portrait) => http<void>(`${path(id)}/studio/relay`, post({ on, portrait })),
};
