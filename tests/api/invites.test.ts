import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Invitations par billets groupés : un lien par billet, offert à un ami qui reçoit son propre billet (nouveau QR). */
const DB = process.env.TEST_DATABASE_URL;
describe.skipIf(!DB)('invitations par billets groupés', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  const tag = `iv${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string): Promise<Out> => {
    const o = (await handle({ method, path, query: {}, body, authorization: token ? `Bearer ${token}` : undefined, ip: `10.6.${Math.floor(ipN / 250) % 250}.${(ipN++ % 250) + 1}` })) as Out;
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
    await pool?.query(`delete from users where email like '%@invite.test'`);
    await pool?.end();
  });

  it('lien d’invitation : seul le propriétaire le crée ; aperçu public sans donnée personnelle ; l’ami récupère un nouveau billet ; usage unique ; expiration', async () => {
    const mk = async (n: string) => {
      const id = `u_${tag}${n}`;
      await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x','participant',$3, true)`, [id, `${id}@invite.test`, JSON.stringify({ name: `Marie${n} Joseph${n}` })]);
      return { id, email: `${id}@invite.test`, token: signToken(id) };
    };
    const org = await mk('o');
    const buyer = await mk('b');
    const friend = await mk('f');
    const stranger = await mk('s');
    const o = await call('POST', '/auth/organizer', { orgName: `Org ${tag}`, country: 'HT' }, org.token);
    await pool.query(`update organizers set data = data || '{"verified": true}'::jsonb where id = $1`, [o.body.organizerId]);
    const ev = await call('PUT', '/org/events', {
      title: `Fête ${tag}`, description: 'Description assez longue', start: '2030-06-01T20:00:00', end: '2030-06-01T23:00:00', currency: 'HTG', status: 'published', seated: false, maxPerPerson: 8,
      venue: { name: 'Salle', address: 'Rue 1', city: 'Port-au-Prince', country: 'HT' }, categories: ['music'], images: [], tags: [],
      tickets: [{ id: 't1', name: 'Entrée', kind: 'free', price: 0, quota: 20, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: '2030-06-01T20:00:00', maxPerOrder: 6 }],
    }, org.token);
    expect(ev.status, JSON.stringify(ev.body)).toBe(200);
    // l'acheteur prend 3 billets d'un coup
    const order = await call('POST', '/orders', { eventId: ev.body.id, items: [{ ticketTypeId: 't1', qty: 3 }], method: 'card', currency: 'HTG', buyer: { name: 'Marie Joseph', email: buyer.email } }, buyer.token);
    expect(order.status, JSON.stringify(order.body)).toBe(200);
    const mine = (await pool.query(`select t.id, t.code from tickets t join orders o on o.id = t.order_id where o.user_id = $1 order by t.id`, [buyer.id])).rows as { id: string; code: string }[];
    expect(mine).toHaveLength(3);
    const [t1, t2] = mine;
    // seul le propriétaire du billet crée le lien
    expect((await call('POST', `/tickets/${t2!.id}/invite`, {}, stranger.token)).status).toBe(404);
    expect((await call('POST', `/tickets/${t2!.id}/invite`, {})).status).toBe(401);
    const inv = await call('POST', `/tickets/${t2!.id}/invite`, {}, buyer.token);
    expect(inv.status, JSON.stringify(inv.body)).toBe(200);
    expect(inv.body.url).toBe(`/e/${ev.body.slug}?invite=${inv.body.token}`);
    // un nouveau lien remplace l'ancien
    const inv2 = await call('POST', `/tickets/${t2!.id}/invite`, {}, buyer.token);
    expect((await call('GET', `/invites/${inv.body.token}`)).body.valid).toBe(false);
    // aperçu public : l'invitant (nom court), l'événement ; ni email ni code de billet
    const peek = await call('GET', `/invites/${inv2.body.token}`);
    expect(peek.body).toMatchObject({ valid: true, inviter: 'Marieb J.', ticketName: 'Entrée', event: { slug: ev.body.slug } });
    expect(JSON.stringify(peek.body)).not.toContain(buyer.email);
    expect(JSON.stringify(peek.body)).not.toContain(t2!.code);
    // l'invitant ne peut pas accepter son propre lien ; sans compte : refusé
    expect((await call('POST', `/invites/${inv2.body.token}/accept`, {}, buyer.token)).status).toBe(409);
    expect((await call('POST', `/invites/${inv2.body.token}/accept`, {})).status).toBe(401);
    // l'ami récupère son billet : nouveau code, billet dans SON compte, ancien billet désactivé
    const ok = await call('POST', `/invites/${inv2.body.token}/accept`, {}, friend.token);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.code).not.toBe(t2!.code);
    const old = (await pool.query(`select status from tickets where id = $1`, [t2!.id])).rows[0];
    expect(old.status).toBe('transferred');
    const fr = (await pool.query(`select t.code, t.status from tickets t join orders o on o.id = t.order_id where o.user_id = $1`, [friend.id])).rows;
    expect(fr).toEqual([{ code: ok.body.code, status: 'valid' }]);
    // les deux autres billets de l'acheteur restent valables
    expect((await pool.query(`select count(*)::int as n from tickets t join orders o on o.id = t.order_id where o.user_id = $1 and t.status = 'valid'`, [buyer.id])).rows[0].n).toBe(2);
    // usage unique
    expect((await call('POST', `/invites/${inv2.body.token}/accept`, {}, stranger.token)).status).toBe(404);
    expect((await call('GET', `/invites/${inv2.body.token}`)).body.valid).toBe(false);
    // expiration
    const inv3 = await call('POST', `/tickets/${t1!.id}/invite`, {}, buyer.token);
    await pool.query(`update ticket_invites set expires_at = now() - interval '1 minute' where token = $1`, [inv3.body.token]);
    expect((await call('GET', `/invites/${inv3.body.token}`)).body).toMatchObject({ valid: false, reason: 'expired' });
    expect((await call('POST', `/invites/${inv3.body.token}/accept`, {}, stranger.token)).status).toBe(404);
    // billet déjà offert : plus d'invitation possible
    expect((await call('POST', `/tickets/${t2!.id}/invite`, {}, buyer.token)).status).toBe(409);
  });
});
