import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/** Direct en ligne : qui peut regarder, un écran par billet, compteur, chat, contrôle d'entrée d'un événement hybride. */
const DB = process.env.TEST_DATABASE_URL;
const VIDEO = 'https://video.exemple.com/secret/live.m3u8';

describe.skipIf(!DB)('Direct en ligne', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  const tag = `st${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string, query: Record<string, string> = {}, userAgent?: string): Promise<Out> =>
    (await handle({ method, path, query, body, userAgent, authorization: token ? `Bearer ${token}` : undefined, ip: `10.9.${Math.floor(ipN / 250) % 250}.${(ipN++ % 250) + 1}` })) as Out;
  async function account(n: string, orgToo = false) {
    const id = `u_${tag}${n}`;
    const email = `${id}@stream.test`;
    await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x','participant',$3, true)`, [id, email, JSON.stringify({ name: `Prénom${n} Nom` })]);
    const token = signToken(id);
    if (orgToo) {
      const o = await call('POST', '/auth/organizer', { orgName: `Org ${tag}${n}`, country: 'HT' }, token);
      await pool.query(`update organizers set data = data || '{"verified": true}'::jsonb where id = $1`, [o.body.organizerId]);
    }
    return { id, token, email };
  }
  const tt = (id: string, access?: string) => ({ id, name: id, kind: 'free', price: 0, quota: 50, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: '2030-06-01T20:00:00', maxPerOrder: 4, ...(access ? { access } : {}) });
  const event = (over: Record<string, unknown> = {}) => ({
    title: `Concert ${tag}`, description: 'Description assez longue', start: '2030-06-01T20:00:00', end: '2030-06-01T23:00:00', currency: 'HTG', status: 'published', seated: false, maxPerPerson: 8,
    venue: { name: 'Salle', address: 'Rue 1', city: 'Port-au-Prince', country: 'HT' }, online: { platform: 'Lecteur EVENT509', url: VIDEO }, categories: ['music'], images: [], tags: [],
    tickets: [tt('place', 'venue'), tt('ligne', 'online'), tt('duo', 'both')], ...over,
  });
  const buy = async (token: string, email: string, eventId: string, ticketTypeId: string, qty = 1) => {
    const o = await call('POST', '/orders', { eventId, items: [{ ticketTypeId, qty }], method: 'card', currency: 'HTG', buyer: { name: 'Test Achat', email } }, token);
    expect(o.status, JSON.stringify(o.body)).toBe(200);
    return o.body;
  };
  let org: Awaited<ReturnType<typeof account>>;
  let ev: { id: string; slug: string };
  const p = (s = '') => `/events/${ev.id}/stream${s}`;
  const dev = (n: string) => `ecran-${n}-0000`;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB;
    process.env.JWT_SECRET = 'q'.repeat(40);
    delete process.env.VERCEL_ENV;
    pool = new pg.Pool({ connectionString: DB });
    ({ handle } = await import('../../api/_lib/handler.js'));
    ({ signToken } = await import('../../api/_lib/auth.js'));
    org = await account('org', true);
    const r = await call('PUT', '/org/events', event(), org.token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    ev = r.body;
  });
  afterAll(async () => {
    for (const x of ['tickets', 'orders']) await pool?.query(`delete from ${x} where event_id in (select id from events where data->>'title' like $1)`, [`%${tag}%`]);
    await pool?.query(`delete from events where data->>'title' like $1`, [`%${tag}%`]);
    await pool?.query(`delete from users where email like '%@stream.test'`);
    await pool?.end();
  });

  it('l’adresse de la vidéo ne sort jamais sans billet en ligne, et jamais avant l’ouverture', async () => {
    const a = await account('a');
    const b = await account('b');
    const place = await buy(a.token, a.email, ev.id, 'place');
    const ligne = await buy(b.token, b.email, ev.id, 'ligne');
    for (const path of [p(), `/events/${ev.id}`, '/bootstrap']) for (const tk of [undefined, a.token, b.token])
      expect(JSON.stringify((await call('GET', path, undefined, tk)).body), `${path}`).not.toContain('secret/live');
    expect((await call('GET', p(), undefined, a.token)).body).toMatchObject({ canWatch: false, status: 'upcoming', open: false });
    expect((await call('POST', p('/pulse'), { device: dev('a') })).status).toBe(401);
    expect((await call('POST', p('/pulse'), { device: dev('a') }, a.token)).status).toBe(403);
    // La commande donne l'adresse de la page du direct, pas celle de la vidéo ; rien pour un billet sur place
    const oa = await call('GET', `/orders/${place.order.id}`, undefined, a.token);
    const ob = await call('GET', `/orders/${ligne.order.id}`, undefined, b.token);
    expect(oa.body.event.online.url).toBe('');
    expect(ob.body.event.online.url).toContain(`/direct/${ev.slug}`);
    // Direct lancé : seul le billet en ligne reçoit la vidéo
    expect((await call('POST', p('/control'), { state: 'live' }, b.token)).status).toBe(403);
    expect((await call('POST', p('/control'), { state: 'live' }, org.token)).body).toMatchObject({ status: 'live', manage: true });
    expect((await call('GET', p(), undefined, b.token)).body).toMatchObject({ canWatch: true, url: VIDEO });
    const no = (await call('GET', p(), undefined, a.token)).body;
    expect(no.canWatch).toBe(false);
    expect(no.url).toBeUndefined();
    expect(no.onlineTicketIds).toEqual(['ligne', 'duo']);
  });

  it('un billet = un écran : le plus ancien est coupé ; le compteur suit ; le billet en ligne devient utilisé', async () => {
    const c = await account('c');
    const o = await buy(c.token, c.email, ev.id, 'ligne');
    const base = (await call('GET', p())).body.viewers;
    expect((await call('POST', p('/pulse'), { device: dev('c1') }, c.token)).body.viewers).toBe(base + 1);
    expect((await call('GET', `/orders/${o.order.id}`, undefined, c.token)).body.tickets[0].status).toBe('used');
    expect((await call('POST', p('/pulse'), { device: dev('c2') }, c.token)).body.viewers).toBeGreaterThan(base);
    const old = await call('POST', p('/pulse'), { device: dev('c1') }, c.token);
    expect([old.status, old.body.code]).toEqual([409, 'stream_elsewhere']);
    expect((await call('POST', p('/pulse'), { device: dev('c2') }, c.token)).body.viewers).toBe(base + 1);
    await call('POST', p('/leave'), { device: dev('c2') }, c.token);
    expect((await call('GET', p())).body.viewers).toBe(base);
  });

  it('deux billets = deux écrans ; un billet « les deux » reste valable pour l’entrée', async () => {
    const d = await account('d');
    const o = await buy(d.token, d.email, ev.id, 'duo', 2);
    for (const n of ['d1', 'd2', 'd1']) expect((await call('POST', p('/pulse'), { device: dev(n) }, d.token)).status).toBe(200);
    const t = (await call('GET', `/orders/${o.order.id}`, undefined, d.token)).body.tickets;
    expect(t.map((x: { status: string }) => x.status)).toEqual(['valid', 'valid']);
    expect((await call('POST', '/org/checkin', { code: t[0].code, eventId: ev.id }, org.token)).body.ok).toBe(true);
  });

  it('un billet en ligne n’ouvre pas la porte ; transféré, il ne donne plus le direct à l’ancien titulaire', async () => {
    const e = await account('e');
    const f = await account('f');
    const o = await buy(e.token, e.email, ev.id, 'ligne');
    expect((await call('POST', '/org/checkin', { code: o.tickets[0].code, eventId: ev.id }, org.token)).body).toMatchObject({ ok: false, reason: 'online_only' });
    expect((await call('POST', `/tickets/${o.tickets[0].id}/transfer`, { to: f.email }, e.token)).status).toBe(200);
    expect((await call('GET', p(), undefined, e.token)).body.canWatch).toBe(false);
    expect((await call('GET', p(), undefined, f.token)).body.canWatch).toBe(true);
  });

  it('chat : lecture, liens refusés, mode lent, retrait, exclusion, réactions, fermeture', async () => {
    const g = await account('g');
    const k = await account('k');
    await buy(g.token, g.email, ev.id, 'ligne');
    await buy(k.token, k.email, ev.id, 'ligne');
    const m = await call('POST', p('/chat'), { body: 'Bonsoir Jacmel !' }, g.token);
    expect(m.status).toBe(200);
    expect((await call('POST', p('/chat'), { body: 'voir https://spam.test' }, g.token)).status).toBe(422);
    const seen = (await call('POST', p('/pulse'), { device: dev('k1') }, k.token)).body;
    expect(seen.messages.at(-1)).toMatchObject({ body: 'Bonsoir Jacmel !', name: 'Prénomg N.', mine: false });
    expect(JSON.stringify(seen)).not.toContain(g.id);
    await call('POST', p('/control'), { slow: 30 }, org.token);
    expect((await call('POST', p('/chat'), { body: 'encore' }, g.token)).body.code).toBe('slow_mode');
    await call('POST', p('/control'), { slow: 0, pinned: 'Bienvenue à tous' }, org.token);
    expect((await call('DELETE', p(`/chat/${m.body.id}`), undefined, k.token)).status).toBe(404);
    expect((await call('DELETE', p(`/chat/${m.body.id}`), undefined, org.token, { ban: '1' })).status).toBe(204);
    const after = (await call('POST', p('/pulse'), { device: dev('k1'), after: m.body.id }, k.token)).body;
    expect(after.removed).toContain(m.body.id);
    expect(after.pinned).toBe('Bienvenue à tous');
    expect((await call('POST', p('/chat'), { body: 'je reviens' }, g.token)).status).toBe(403);
    expect((await call('POST', p('/react'), { emoji: '🔥' }, k.token)).body.reactions['🔥']).toBe(1);
    expect((await call('POST', p('/react'), { emoji: '🔥' }, k.token)).body.reactions['🔥']).toBe(2);
    expect((await call('POST', p('/react'), { emoji: '💣' }, k.token)).status).toBe(422);
    await call('POST', p('/control'), { state: 'ended' }, org.token);
    expect((await call('POST', p('/chat'), { body: 'fini ?' }, k.token)).status).toBe(409);
    expect((await call('GET', p(), undefined, k.token)).body.url).toBeUndefined();
    await call('POST', p('/control'), { replay: true }, org.token);
    expect((await call('GET', p(), undefined, k.token)).body.url).toBe(VIDEO);
  });

  it('hybride sans aucun billet en ligne : refusé ; événement seulement en ligne : tous les billets donnent accès', async () => {
    expect((await call('PUT', '/org/events', event({ title: `Refus ${tag}`, tickets: [tt('place', 'venue')] }), org.token)).status).toBe(422);
    const r = await call('PUT', '/org/events', event({ title: `Zoom ${tag}`, venue: null, tickets: [tt('x', 'venue')] }), org.token);
    const w = await account('w');
    await buy(w.token, w.email, r.body.id, 'x');
    expect((await call('GET', `/events/${r.body.id}/stream`, undefined, w.token)).body.canWatch).toBe(true);
  });

  it('régie (OBS, encodeur) : clé réservée à l’équipe, jamais enregistrée ; lecture par lien signé à durée limitée', async () => {
    const { generateKeyPairSync, createPublicKey, verify } = await import('node:crypto');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = Buffer.from(privateKey.export({ format: 'pem', type: 'pkcs8' })).toString('base64');
    let key = 'CLE-REGIE-1';
    let status = 'active';
    let made = 0;
    const real = globalThis.fetch;
    const calls: string[] = [];
    const relay: { method: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (String(url).startsWith('https://essai.livekit.cloud/')) {
        const method = String(url).split('/').at(-1)!;
        relay.push({ method, body: JSON.parse(String(init.body)) });
        return Response.json(method === 'ListEgress' ? { items: relay.some((x) => x.method === 'StartParticipantEgress') ? [{ egress_id: 'EG_1' }] : [] } : { egress_id: 'EG_1' });
      }
      const path = String(url).replace('https://api.mux.com', '');
      if (path === String(url)) return real(url, init);
      calls.push(`${init.method} ${path}`);
      if (path.endsWith('/reset-stream-key')) key = 'CLE-REGIE-2';
      if (path === '/system/v1/signing-keys') return Response.json({ data: { id: 'kid1', private_key: pem } });
      if (path === '/video/v1/live-streams') { made++; status = 'active'; }
      return Response.json({ data: { id: `input${made}`, stream_key: key, srt_passphrase: 'pp', status, test: true, playback_ids: [{ id: `lecture${made}`, policy: 'signed' }] } });
    });
    const off = await call('PUT', '/org/events', event({ title: `Sans régie ${tag}`, online: { platform: 'Régie / OBS', url: '', regie: true } }), org.token);
    expect(off.status).toBe(422);
    Object.assign(process.env, { MUX_TOKEN_ID: 'acct', MUX_TOKEN_SECRET: 'tok', MUX_TEST_MODE: '1' });
    try {
      const r = await call('PUT', '/org/events', event({ title: `Régie ${tag}`, online: { platform: 'Régie / OBS', url: '', regie: true } }), org.token);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const base = `/events/${r.body.id}/stream`;
      const x = await account('x');
      await buy(x.token, x.email, r.body.id, 'ligne');
      expect((await call('GET', `${base}/ingest`)).status).toBe(401);
      expect((await call('GET', `${base}/ingest`, undefined, x.token)).status).toBe(403);
      const i = await call('GET', `${base}/ingest`, undefined, org.token);
      expect(i.body).toMatchObject({ rtmps: { key: 'CLE-REGIE-1' }, signal: true });
      expect((await call('POST', `${base}/ingest`, {}, org.token)).body.rtmps.key).toBe('CLE-REGIE-2');
      expect(calls.filter((c) => c === 'POST /video/v1/live-streams')).toHaveLength(1);
      const stored = JSON.stringify((await pool.query(`select * from event_streams where event_id = $1`, [r.body.id])).rows);
      expect(stored).toContain('input1');
      expect(stored).not.toContain('CLE-REGIE');
      expect((await call('GET', base, undefined, x.token)).body.url).toBeUndefined();
      await call('POST', `${base}/control`, { state: 'live' }, org.token);
      const seen = (await call('GET', base, undefined, x.token)).body;
      expect(JSON.stringify(seen)).not.toContain('CLE-REGIE');
      const m = /^https:\/\/stream\.mux\.com\/lecture1\.m3u8\?token=([\w.-]+)$/.exec(seen.url)!;
      const [h, pl, sig] = m[1]!.split('.') as [string, string, string];
      expect(verify('RSA-SHA256', Buffer.from(`${h}.${pl}`), createPublicKey(privateKey), Buffer.from(sig, 'base64url'))).toBe(true);
      const claims = JSON.parse(Buffer.from(pl, 'base64url').toString());
      expect(claims).toMatchObject({ sub: 'lecture1', aud: 'v' });
      expect(claims.exp - Date.now() / 1000).toBeLessThanOrEqual(12 * 3600);
      expect((await call('GET', base, undefined, x.token)).body.url).toBe(seen.url);
      // Studio navigateur : désactivé sans LiveKit, puis jeton limité au salon de l'événement et envoi vers la régie
      expect((await call('POST', `${base}/studio`, {}, org.token)).status).toBe(503);
      Object.assign(process.env, { LIVEKIT_URL: 'wss://essai.livekit.cloud', LIVEKIT_API_KEY: 'lk-cle', LIVEKIT_API_SECRET: 'lk-secret' });
      expect((await call('POST', `${base}/studio`, {}, x.token)).status).toBe(403);
      expect((await call('POST', `${base}/studio/relay`, { on: true }, x.token)).status).toBe(403);
      expect((await call('GET', base, undefined, org.token)).body.studio).toBe(true);
      expect((await call('GET', base, undefined, x.token)).body.studio).toBeUndefined();
      const access = (await call('POST', `${base}/studio`, { room: 'autre' }, org.token)).body;
      expect(access.url).toBe('wss://essai.livekit.cloud');
      expect(JSON.stringify(access)).not.toContain('lk-secret');
      const [jh, jp, js] = access.token.split('.') as [string, string, string];
      const { createHmac } = await import('node:crypto');
      expect(createHmac('sha256', 'lk-secret').update(`${jh}.${jp}`).digest('base64url')).toBe(js);
      const grant = JSON.parse(Buffer.from(jp, 'base64url').toString());
      expect(grant.video).toMatchObject({ room: `direct-${r.body.id}`, roomJoin: true, canSubscribe: false, canPublishData: false });
      expect(grant.exp - Date.now() / 1000).toBeLessThanOrEqual(600);
      expect((await call('POST', `${base}/studio/relay`, { on: true, portrait: true }, org.token)).status).toBe(204);
      expect(relay.at(-1)).toMatchObject({ method: 'StartParticipantEgress', body: { room_name: `direct-${r.body.id}`, preset: 'PORTRAIT_H264_720P_30', stream_outputs: [{ protocol: 'RTMP', urls: ['rtmps://global-live.mux.com:443/app/CLE-REGIE-2'] }] } });
      expect((await call('POST', `${base}/studio/relay`, { on: false }, org.token)).status).toBe(204);
      expect(relay.at(-1)).toEqual({ method: 'StopEgress', body: { egress_id: 'EG_1' } });
      // L'essai de 5 minutes est terminé : une entrée neuve est préparée
      status = 'disabled';
      await call('GET', `${base}/ingest`, undefined, org.token);
      expect(calls.filter((c) => c === 'POST /video/v1/live-streams')).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      for (const k of ['TOKEN_ID', 'TOKEN_SECRET', 'TEST_MODE']) delete process.env[`MUX_${k}`];
      for (const k of ['URL', 'API_KEY', 'API_SECRET']) delete process.env[`LIVEKIT_${k}`];
      await pool.query(`delete from stream_keys where account = 'acct'`);
    }
  });

  it('Zoom : l’adresse n’est donnée qu’à l’application ; l’administration peut brancher le direct', async () => {
    const boss = await account('boss');
    await pool.query(`update users set role = 'admin' where id = $1`, [boss.id]);
    const made = await call('PUT', '/org/events', event({ title: `Zoom ${tag}`, online: null }), org.token);
    const id = made.body.id as string;
    const link = 'https://us02web.zoom.us/j/123456789?pwd=abc';
    expect((await call('POST', `/admin/events/${id}/online`, { platform: 'Zoom', url: link }, org.token)).status).toBe(403);
    expect((await call('POST', `/admin/events/${id}/online`, { platform: 'Zoom', url: 'http://zoom.us/j/1' }, boss.token)).status).toBe(422);
    expect((await call('POST', `/admin/events/${id}/online`, { platform: 'Zoom', url: link }, boss.token)).body.online).toMatchObject({ platform: 'Zoom', url: link });
    // L'organisateur branche le direct de ses propres événements seulement
    const other = await account('autre', true);
    expect((await call('POST', `/org/events/${id}/online`, { platform: 'Zoom', url: link }, other.token)).status).toBe(404);
    expect((await call('POST', `/org/events/${id}/online`, { platform: 'Zoom', url: link }, org.token)).status).toBe(200);
    const fan = await account('fan');
    await buy(fan.token, fan.email, id, 'ligne');
    await call('POST', `/events/${id}/stream/control`, { state: 'live' }, boss.token);
    const web = (await call('GET', `/events/${id}/stream`, undefined, fan.token, {}, 'Mozilla/5.0 Chrome')).body;
    expect(web).toMatchObject({ canWatch: true, appOnly: true });
    expect(JSON.stringify(web)).not.toContain('123456789');
    expect((await call('GET', `/events/${id}/stream`, undefined, fan.token, {}, 'Dart/3.9 (dart:io)')).body.url).toBe(link);
    // L'équipe (administration) garde le lien sur le site
    expect((await call('GET', `/events/${id}/stream`, undefined, boss.token)).body.url).toBe(link);
  });
});

describe.skipIf(!DB)('Direct Zoom et configuration par l’administration', () => {
  it('reconnaît Zoom et l’application', async () => {
    const { isZoom, fromApp } = await import('../../api/_lib/stream.js');
    expect(isZoom('https://us02web.zoom.us/j/123456789?pwd=x')).toBe(true);
    expect(isZoom('https://zoom.us.exemple.com/j/1')).toBe(false);
    expect(isZoom('https://youtu.be/abcdefghijk')).toBe(false);
    expect(fromApp('Dart/3.9 (dart:io)')).toBe(true);
    expect(fromApp('Mozilla/5.0 (Linux; Android 14) EVENT509App')).toBe(true);
    expect(fromApp('Mozilla/5.0 (Linux; Android 14) Chrome/130')).toBe(false);
    expect(fromApp(undefined)).toBe(false);
  });
});
