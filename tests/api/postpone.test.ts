import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Report d'un événement : nouvelle date, motif, acheteurs prévenus, remboursement possible. */
const DB = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB)('Report d’un événement', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  const tag = `pp${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string, ip?: string): Promise<Out> => {
    const o = (await handle({ method, path, query: {}, body, authorization: token ? `Bearer ${token}` : undefined, ip: ip ?? `10.8.${Math.floor(ipN / 250)}.${(ipN++ % 250) + 1}` })) as Out;
    return o.status === 204 ? { ...o, status: 200 } : o;
  };
  async function account(n: string, role = 'participant') {
    const id = `u_${tag}${n}`;
    await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x',$3,$4, true)`, [id, `${id}@report.test`, role, JSON.stringify({ name: `Compte ${n}` })]);
    return { id, token: signToken(id) };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = DB;
    process.env.JWT_SECRET = 'q'.repeat(40);
    delete process.env.VERCEL_ENV;
    pool = new pg.Pool({ connectionString: DB });
    ({ handle } = await import('../../api/_lib/handler.js'));
    ({ signToken } = await import('../../api/_lib/auth.js'));
  });
  afterAll(async () => {
    await pool?.query(`delete from users where email like '%@report.test'`);
    await pool?.end();
  });

  it('change la date, garde le motif, prévient les détenteurs et ouvre le remboursement', async () => {
    const owner = await account('o');
    const buyer = await account('b');
    await call('POST', '/auth/organizer', { orgName: `Org ${tag}`, country: 'HT' }, owner.token);
    const ev = await call('PUT', '/org/events', {
      title: `Bal ${tag}`, description: 'Description assez longue', start: '2030-06-01T20:00:00', end: '2030-06-01T23:00:00', currency: 'HTG', status: 'published', seated: false, maxPerPerson: 8, refundDays: 0,
      venue: { name: 'Salle', address: 'Rue 1', city: 'Jacmel', country: 'HT' }, categories: ['music'], images: [], tags: [],
      tickets: [{ id: 't1', name: 'Entrée', kind: 'free', price: 0, quota: 50, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: '2030-06-01T20:00:00', maxPerOrder: 6 }],
    }, owner.token);
    expect(ev.status, JSON.stringify(ev.body)).toBe(200);
    await pool.query(`update events set data = data || '{"status":"published"}'::jsonb where id = $1`, [ev.body.id]);
    const order = await call('POST', '/orders', { eventId: ev.body.id, items: [{ ticketTypeId: 't1', qty: 1 }], method: 'moncash', currency: 'HTG', buyer: { name: 'Acheteur', email: `${buyer.id}@report.test`, phone: '+50937000000' } }, buyer.token);
    expect(order.status, JSON.stringify(order.body)).toBe(200);
    const next = { start: '2030-07-05T19:00', end: '2030-07-05T23:00', reason: 'Fortes pluies annoncées sur la ville' };
    expect((await call('POST', `/org/events/${ev.body.id}/postpone`, { ...next, reason: 'non' }, owner.token)).status).toBe(422);
    expect((await call('POST', `/org/events/${ev.body.id}/postpone`, { ...next, start: '2020-01-01T10:00', end: '2020-01-01T12:00' }, owner.token)).status).toBe(422);
    expect((await call('POST', `/org/events/${ev.body.id}/postpone`, next, buyer.token)).status).toBeGreaterThanOrEqual(401);
    const r = await call('POST', `/org/events/${ev.body.id}/postpone`, next, owner.token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.holders).toBe(1);
    expect(r.body.event).toMatchObject({ start: next.start, postponed: { from: '2030-06-01T20:00:00', reason: next.reason } });
    expect(r.body.event.tickets[0].salesEnd).toBe(next.start);
    const inbox = await pool.query(`select * from inbox where user_id = $1`, [buyer.id]);
    expect(JSON.stringify(inbox.rows)).toContain('Fortes pluies');
    // l'événement refusait tout remboursement : le report en ouvre un
    const refund = await call('POST', `/orders/${order.body.order.id}/refund`, { reason: 'La nouvelle date ne me convient pas' }, buyer.token);
    expect(refund.status, JSON.stringify(refund.body)).toBe(200);
  });
});
