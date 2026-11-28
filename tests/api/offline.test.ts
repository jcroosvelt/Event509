import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Contrôle d'entrée sans connexion : option de l'organisateur, synchronisation, doublons, rotation de la clé. */
const DB = process.env.TEST_DATABASE_URL;
describe.skipIf(!DB)('contrôle sans connexion (option)', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  const tag = `of${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string, query: Record<string, string> = {}): Promise<Out> => {
    const o = (await handle({ method, path, query, body, authorization: token ? `Bearer ${token}` : undefined, ip: `10.8.${Math.floor(ipN / 250) % 250}.${(ipN++ % 250) + 1}` })) as Out;
    return o.status === 204 ? { ...o, status: 200 } : o;
  };
  beforeAll(async () => {
    process.env.DATABASE_URL = DB;
    process.env.JWT_SECRET = 'q'.repeat(40);
    delete process.env.VERCEL_ENV;
    pool = new pg.Pool({ connectionString: DB });
    ({ handle } = await import('../../api/_lib/handler.js'));
    ({ signToken } = await import('../../api/_lib/auth.js'));
  });
  afterAll(async () => {
    await pool?.query(`delete from users where email like '%@of.test'`);
    await pool?.end();
  });

  it('désactivé par défaut ; activé par l’organisateur ; doublon signalé ; rotation de la clé refuse les anciennes entrées', async () => {
    const mk = async (n: string) => {
      const id = `u_${tag}${n}`;
      await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x','participant',$3, true)`, [id, `${id}@of.test`, JSON.stringify({ name: `Agent${n} Test${n}` })]);
      return { id, email: `${id}@of.test`, token: signToken(id) };
    };
    const org = await mk('o');
    const buyer = await mk('b');
    const o = await call('POST', '/auth/organizer', { orgName: `Org ${tag}`, country: 'HT' }, org.token);
    await pool.query(`update organizers set data = data || '{"verified": true}'::jsonb where id = $1`, [o.body.organizerId]);
    const draft = {
      title: `Soirée ${tag}`, description: 'Description assez longue', start: '2030-06-01T20:00:00', end: '2030-06-01T23:00:00', currency: 'HTG', status: 'published', seated: false, maxPerPerson: 8,
      venue: { name: 'Salle', address: 'Rue 1', city: 'Port-au-Prince', country: 'HT' }, categories: ['music'], images: [], tags: [],
      tickets: [{ id: 't1', name: 'Entrée', kind: 'free', price: 0, quota: 20, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: '2030-06-01T20:00:00', maxPerOrder: 6 }],
    };
    const ev = await call('PUT', '/org/events', draft, org.token);
    expect(ev.status, JSON.stringify(ev.body)).toBe(200);
    expect(ev.body.offlineCheckin).toBeUndefined();
    const order = await call('POST', '/orders', { eventId: ev.body.id, items: [{ ticketTypeId: 't1', qty: 2 }], method: 'card', currency: 'HTG', buyer: { name: 'Marie J', email: buyer.email } }, buyer.token);
    expect(order.status, JSON.stringify(order.body)).toBe(200);
    const tks = (await call('GET', '/me/tickets', undefined, buyer.token)).body as { code: string; qrKey?: string }[];
    expect(tks).toHaveLength(2);
    expect(tks[0]!.qrKey).toBeUndefined();
    const [a, b] = tks;
    const at = new Date(Date.now() - 600_000).toISOString();
    // Option désactivée : la synchronisation est refusée
    const off = await call('GET', '/org/checkin/offline', undefined, org.token, { eventId: ev.body.id });
    expect(off.body).toMatchObject({ enabled: false, epoch: 1 });
    const r0 = await call('POST', '/org/checkin/sync', { epoch: 1, scans: [{ code: a!.code, at, eventId: ev.body.id }] }, org.token);
    expect(r0.body.results[0]).toMatchObject({ result: 'invalid', reason: 'offline_disabled' });
    // L'organisateur active l'option (la clé reste tenue par le serveur)
    const on = await call('PUT', '/org/events', { ...ev.body, offlineCheckin: true, offlineEpoch: 99 }, org.token);
    expect(on.body.offlineCheckin).toBe(true);
    expect(on.body.offlineEpoch).toBe(1);
    // Un scanner en ligne valide a ; un autre, hors ligne, a aussi scanné a et b
    expect((await call('POST', '/org/checkin', { code: a!.code, eventId: ev.body.id }, org.token)).body.ok).toBe(true);
    const sync = await call('POST', '/org/checkin/sync', { epoch: 1, scans: [{ code: b!.code, at, eventId: ev.body.id }, { code: a!.code, at, eventId: ev.body.id }, { code: 'E509-ZZZZ-ZZZZ', at, eventId: ev.body.id }] }, org.token);
    expect(sync.status, JSON.stringify(sync.body)).toBe(200);
    expect(sync.body.results.map((r: { result: string }) => r.result)).toEqual(['accepted', 'duplicate', 'unknown']);
    expect((await call('GET', `/org/events/${ev.body.id}/live`, undefined, org.token)).body.duplicates).toBe(1);
    // Rotation : seule l'organisation la fait ; l'ancienne clé est refusée
    expect((await call('POST', `/org/events/${ev.body.id}/offline/rotate`, {}, buyer.token)).status).toBeGreaterThanOrEqual(401);
    const rot = await call('POST', `/org/events/${ev.body.id}/offline/rotate`, {}, org.token);
    expect(rot.body.epoch).toBe(2);
    const r1 = await call('POST', '/org/checkin/sync', { epoch: 1, scans: [{ code: b!.code, at, eventId: ev.body.id }] }, org.token);
    expect(r1.body.results[0]).toMatchObject({ result: 'invalid', reason: 'key_changed' });
    expect((await call('GET', '/org/checkin/offline', undefined, org.token, { eventId: ev.body.id })).body.epoch).toBe(2);
  });
});
