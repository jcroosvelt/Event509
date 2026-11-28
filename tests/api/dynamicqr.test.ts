import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** QR dynamique + contrôle d'entrée hors ligne en équipe. */
const DB = process.env.TEST_DATABASE_URL;
describe.skipIf(!DB)('QR dynamique et entrées hors ligne', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  let qr: typeof import('../../api/_lib/qr.js');
  const tag = `dq${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string, query: Record<string, string> = {}): Promise<Out> => {
    const o = (await handle({ method, path, query, body, authorization: token ? `Bearer ${token}` : undefined, ip: `10.7.${Math.floor(ipN / 250) % 250}.${(ipN++ % 250) + 1}` })) as Out;
    return o.status === 204 ? { ...o, status: 200 } : o;
  };
  beforeAll(async () => {
    process.env.DATABASE_URL = DB;
    process.env.JWT_SECRET = 'q'.repeat(40);
    delete process.env.VERCEL_ENV;
    pool = new pg.Pool({ connectionString: DB });
    ({ handle } = await import('../../api/_lib/handler.js'));
    ({ signToken } = await import('../../api/_lib/auth.js'));
    qr = await import('../../api/_lib/qr.js');
  });
  afterAll(async () => {
    await pool?.query(`delete from users where email like '%@dq.test'`);
    await pool?.end();
  });

  it('signature, expiration et falsification', () => {
    const key = qr.eventQrKey('ev1');
    const k = qr.ticketQrKey('ev1', 'E509-AAAA-BBBB');
    const now = Date.now();
    const p = qr.parseQr(qr.qrPayload(k, 'E509-AAAA-BBBB', now))!;
    expect(qr.verifyQr(key, p, now)).toBe('ok');
    expect(qr.verifyQr(key, p, now + 60_000)).toBe('ok');
    expect(qr.verifyQr(key, p, now + 10 * 60_000)).toBe('expired');
    expect(qr.verifyQr(key, { ...p, code: 'E509-AAAA-CCCC' }, now)).toBe('bad');
    expect(qr.verifyQr(qr.eventQrKey('ev2'), p, now)).toBe('bad');
    expect(qr.parseQr('E509-AAAA-BBBB')).toBeNull();
  });

  it('événement dynamique : QR statique refusé, QR signé accepté, clé du billet réservée au détenteur, synchro avec doublon', async () => {
    const mk = async (n: string) => {
      const id = `u_${tag}${n}`;
      await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x','participant',$3, true)`, [id, `${id}@dq.test`, JSON.stringify({ name: `Agent${n} Test${n}` })]);
      return { id, email: `${id}@dq.test`, token: signToken(id) };
    };
    const org = await mk('o');
    const buyer = await mk('b');
    const o = await call('POST', '/auth/organizer', { orgName: `Org ${tag}`, country: 'HT' }, org.token);
    await pool.query(`update organizers set data = data || '{"verified": true}'::jsonb where id = $1`, [o.body.organizerId]);
    const ev = await call('PUT', '/org/events', {
      title: `Soirée ${tag}`, description: 'Description assez longue', start: '2030-06-01T20:00:00', end: '2030-06-01T23:00:00', currency: 'HTG', status: 'published', seated: false, maxPerPerson: 8, dynamicQr: true,
      venue: { name: 'Salle', address: 'Rue 1', city: 'Port-au-Prince', country: 'HT' }, categories: ['music'], images: [], tags: [],
      tickets: [{ id: 't1', name: 'Entrée', kind: 'free', price: 0, quota: 20, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: '2030-06-01T20:00:00', maxPerOrder: 6 }],
    }, org.token);
    expect(ev.status, JSON.stringify(ev.body)).toBe(200);
    expect(ev.body.dynamicQr).toBe(true);
    const order = await call('POST', '/orders', { eventId: ev.body.id, items: [{ ticketTypeId: 't1', qty: 2 }], method: 'card', currency: 'HTG', buyer: { name: 'Marie J', email: buyer.email } }, buyer.token);
    expect(order.status, JSON.stringify(order.body)).toBe(200);
    // le détenteur reçoit la clé de son billet ; pas le personnel via les billets d'un autre
    const mine = await call('GET', '/me/tickets', undefined, buyer.token);
    expect(mine.body).toHaveLength(2);
    const [a, b] = mine.body as { code: string; qrKey?: string }[];
    expect(a!.qrKey).toBeTruthy();
    // clés de contrôle : seulement le personnel
    expect((await call('GET', '/org/checkin/keys', undefined, buyer.token, { eventId: ev.body.id })).status).toBeGreaterThanOrEqual(401);
    const keys = await call('GET', '/org/checkin/keys', undefined, org.token, { eventId: ev.body.id });
    expect(keys.body.dynamic).toBe(true);
    expect(keys.body.key).toBeTruthy();
    // le QR statique (code simple) est refusé, la saisie manuelle de l'organisateur est acceptée en repli
    const st = await call('POST', '/org/checkin', { code: a!.code, eventId: ev.body.id }, org.token);
    expect(st.body).toMatchObject({ ok: false, reason: 'static_qr' });
    // QR signé : accepté une fois, puis « déjà utilisé »
    const k = Buffer.from(a!.qrKey!, 'base64url');
    const good = qr.qrPayload(k, a!.code, Date.now());
    expect((await call('POST', '/org/checkin', { code: good, eventId: ev.body.id }, org.token)).body.ok).toBe(true);
    expect((await call('POST', '/org/checkin', { code: good, eventId: ev.body.id }, org.token)).body).toMatchObject({ ok: false, reason: 'used' });
    // QR périmé (capture ancienne) et falsifié
    const old = qr.qrPayload(qr.ticketQrKey(ev.body.id, b!.code), b!.code, Date.now() - 20 * 60_000);
    expect((await call('POST', '/org/checkin', { code: old, eventId: ev.body.id }, org.token)).body.reason).toBe('expired_qr');
    expect((await call('POST', '/org/checkin', { code: `E5.${b!.code}.${qr.slotOf(Date.now())}.AAAAAAAAAAAAAA`, eventId: ev.body.id }, org.token)).body.reason).toBe('bad_qr');
    // synchro hors ligne : b accepté à l'heure du scan ; a déjà utilisé → doublon
    const at = new Date(Date.now() - 600_000).toISOString();
    const sync = await call('POST', '/org/checkin/sync', { scans: [
      { code: qr.qrPayload(qr.ticketQrKey(ev.body.id, b!.code), b!.code, Date.parse(at)), at, eventId: ev.body.id },
      { code: qr.qrPayload(k, a!.code, Date.parse(at)), at, eventId: ev.body.id },
      { code: 'E509-ZZZZ-ZZZZ', at, eventId: ev.body.id },
    ] }, org.token);
    expect(sync.status, JSON.stringify(sync.body)).toBe(200);
    expect(sync.body.results.map((r: { result: string }) => r.result)).toEqual(['accepted', 'duplicate', 'unknown']);
    const live = await call('GET', `/org/events/${ev.body.id}/live`, undefined, org.token);
    expect(live.body.duplicates).toBe(1);
  });
});
