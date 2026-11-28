import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Boîte de notifications du compte et rappels automatiques (sans dépendre des notifications push). */
const DB = process.env.TEST_DATABASE_URL;
describe.skipIf(!DB)('boîte de notifications et rappels', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  const tag = `ib${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string, authorization?: string): Promise<Out> => {
    const o = (await handle({ method, path, query: {}, body, authorization: authorization ?? (token ? `Bearer ${token}` : undefined), ip: `10.7.${Math.floor(ipN / 250) % 250}.${(ipN++ % 250) + 1}` })) as Out;
    return o.status === 204 ? { ...o, status: 200 } : o;
  };
  beforeAll(async () => {
    process.env.DATABASE_URL = DB;
    process.env.JWT_SECRET = 'q'.repeat(40);
    process.env.CRON_SECRET = 'cron-secret-for-tests-0123456789';
    delete process.env.VERCEL_ENV;
    pool = new pg.Pool({ connectionString: DB });
    ({ handle } = await import('../../api/_lib/handler.js'));
    ({ signToken } = await import('../../api/_lib/auth.js'));
  });
  afterAll(async () => {
    await pool?.query(`delete from users where email like '%@inbox.test'`);
    await pool?.end();
  });

  it('la veille de l’événement, le détenteur d’un billet reçoit un rappel dans sa boîte (une seule fois) ; il le lit ; le compte voisin ne voit rien', async () => {
    const mk = async (n: string) => {
      const id = `u_${tag}${n}`;
      await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x','participant',$3, true)`, [id, `${id}@inbox.test`, JSON.stringify({ name: `Prénom${n} Nom${n}` })]);
      return { id, token: signToken(id) };
    };
    const org = await mk('o');
    const buyer = await mk('b');
    const other = await mk('c');
    const o = await call('POST', '/auth/organizer', { orgName: `Org ${tag}`, country: 'HT' }, org.token);
    await pool.query(`update organizers set data = data || '{"verified": true}'::jsonb where id = $1`, [o.body.organizerId]);
    const nowLocal = new Date().toLocaleString('sv-SE', { timeZone: 'America/Port-au-Prince' }).replace(' ', 'T');
    const tomorrow = new Date(Date.parse(`${nowLocal}Z`) + 86_400_000).toISOString().slice(0, 10);
    const ev = await call('PUT', '/org/events', {
      title: `Fête ${tag}`, description: 'Description assez longue', start: `${tomorrow}T20:00:00`, end: `${tomorrow}T23:00:00`, currency: 'HTG', status: 'published', seated: false, maxPerPerson: 8,
      venue: { name: 'Salle', address: 'Rue 1', city: 'Port-au-Prince', country: 'HT' }, categories: ['music'], images: [], tags: [],
      tickets: [{ id: 't1', name: 'Entrée', kind: 'free', price: 0, quota: 20, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: `${tomorrow}T20:00:00`, maxPerOrder: 4 }],
    }, org.token);
    expect(ev.status, JSON.stringify(ev.body)).toBe(200);
    const order = await call('POST', '/orders', { eventId: ev.body.id, items: [{ ticketTypeId: 't1', qty: 1 }], method: 'card', currency: 'HTG', buyer: { name: 'Prénomb Nomb', email: `${buyer.id}@inbox.test` } }, buyer.token);
    expect(order.status, JSON.stringify(order.body)).toBe(200);
    // sans le bon secret : refusé
    expect((await call('GET', '/cron/reminders', undefined, undefined, 'Bearer mauvais')).status).toBe(401);
    const run = await call('GET', '/cron/reminders', undefined, undefined, `Bearer ${process.env.CRON_SECRET}`);
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    const box = await call('GET', '/me/inbox', undefined, buyer.token);
    const rappel = box.body.items.find((i: { title: string; body: string }) => i.title === 'Rappel' && i.body.includes(`Fête ${tag}`));
    expect(rappel, JSON.stringify(box.body)).toBeTruthy();
    expect(rappel).toMatchObject({ kind: 'reminder', read: false });
    expect(rappel.url).toContain('/e/');
    expect(box.body.unread).toBeGreaterThanOrEqual(1);
    // un second passage du cron n'envoie pas deux fois le même rappel
    await call('GET', '/cron/reminders', undefined, undefined, `Bearer ${process.env.CRON_SECRET}`);
    const again = await call('GET', '/me/inbox', undefined, buyer.token);
    expect(again.body.items.filter((i: { body: string }) => i.body.includes(`Fête ${tag}`))).toHaveLength(1);
    // lecture : une notification, puis toutes
    expect((await call('POST', '/me/inbox/read', { id: rappel.id }, buyer.token)).status).toBe(200);
    expect((await call('GET', '/me/inbox', undefined, buyer.token)).body.items.find((i: { id: string }) => i.id === rappel.id).read).toBe(true);
    // chaque compte ne voit que sa boîte
    expect((await call('GET', '/me/inbox', undefined, other.token)).body.items.filter((i: { body: string }) => i.body.includes(`Fête ${tag}`))).toHaveLength(0);
    expect((await call('GET', '/me/inbox')).status).toBe(401);
    expect((await call('POST', '/me/inbox/read', {}, other.token)).status).toBe(200);
  });
});
