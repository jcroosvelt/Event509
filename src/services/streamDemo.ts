import type { LiveMessage, StreamApi, StreamState } from './stream';

/** Faux direct de la version de démonstration et des tests de bout en bout. */
const state: StreamState = {
  status: 'live', open: true, startsIn: 0, viewers: 128, canWatch: true, replay: false, onlineTicketIds: [], chatOn: true, slow: 0,
  pinned: null, reactions: {}, team: true, manage: true, platform: 'Démonstration', url: 'https://video.example.com/live/master.m3u8', peak: 140, state: null, regie: true,
};
let messages: LiveMessage[] = [{ id: 1, name: 'Équipe', body: 'Bienvenue dans le direct !', staff: true, at: new Date().toISOString(), mine: false }];
const removed: number[] = [];

export const demoStream: StreamApi = {
  get: async () => ({ ...state }),
  ingest: async (_id, rotate) => ({ rtmps: { url: 'rtmps://demo.example.com/live/', key: rotate ? 'cle-de-demonstration-2' : 'cle-de-demonstration' }, srt: { url: 'srt://demo.example.com:778', streamId: 'demo', passphrase: 'phrase-de-demonstration' }, signal: false }),
  regieAvailable: async () => true,
  // Pas de serveur en démonstration : le studio navigateur n'est pas proposé
  studio: async () => ({ url: '', token: '' }),
  studioRelay: async () => {},
  pulse: async (_id, _device, after) => ({ status: state.status, open: state.open, viewers: state.viewers, chatOn: !!state.chatOn, slow: state.slow ?? 0, pinned: state.pinned ?? null, reactions: { ...state.reactions }, messages: messages.filter((m) => m.id > after), removed, next: 3000 }),
  leave: () => {},
  say: async (_id, body) => {
    const m = { id: (messages.at(-1)?.id ?? 0) + 1, name: 'Vous', body, staff: false, at: new Date().toISOString(), mine: true };
    messages.push(m);
    return m;
  },
  unsay: async (_id, mid) => { removed.push(mid); messages = messages.filter((m) => m.id !== mid); },
  react: async (_id, e) => ({ reactions: (state.reactions = { ...state.reactions, [e]: (state.reactions?.[e] ?? 0) + 1 }) }),
  control: async (_id, c) => {
    const { state: s, ...rest } = c;
    if (s) Object.assign(state, { state: s === 'auto' ? null : s, status: s === 'ended' ? 'ended' : 'live', open: s !== 'ended' });
    return { ...Object.assign(state, rest) };
  },
};
