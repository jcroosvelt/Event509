import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Campagnes boost façon Meta Ads : audience, emplacements, affichages facturés, clics, crédit pour le reste. */
const DB = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB)('Campagnes boost', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  const tag = `bs${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string, ip?: string): Promise<Out> => {
    const o = (await handle({ method, path, query: {}, body, authorization: token ? `Bearer ${token}` : undefined, ip: ip ?? `10.8.${Math.floor(ipN / 250)}.${(ipN++ % 250) + 1}` })) as Out;
    return o.status === 204 ? { ...o, status: 200 } : o;
  };
  async function account(n: string, role = 'participant') {
    const id = `u_${tag}${n}`;
    await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x',$3,$4, true)`, [id, `${id}@boost.test`, role, JSON.stringify({ name: `Compte ${n}` })]);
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
    await pool?.query(`delete from event_boosts where event_id in (select id from events where data->>'title' like $1)`, [`%${tag}%`]);
    await pool?.query(`delete from users where email like '%@boost.test'`);
    await pool?.end();
  });

  it('audience respectée, un affichage facturé par personne et par jour, clics, arrêt : le reste devient un crédit réutilisable', async () => {
    const owner = await account('o');
    const admin = await account('a', 'admin');
    const o = await call('POST', '/auth/organizer', { orgName: `Org ${tag}`, country: 'HT' }, owner.token);
    const ev = await call('PUT', '/org/events', {
      title: `Fête ${tag}`, description: 'Description assez longue', start: '2030-06-01T20:00:00', end: '2030-06-01T23:00:00', currency: 'HTG', status: 'published', seated: false, maxPerPerson: 8,
      venue: { name: 'Salle', address: 'Rue 1', city: 'Jacmel', country: 'HT' }, categories: ['music'], images: [], tags: [],
      tickets: [{ id: 't1', name: 'Entrée', kind: 'free', price: 0, quota: 50, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: '2030-06-01T20:00:00', maxPerOrder: 6 }],
    }, owner.token);
    expect(ev.status, JSON.stringify(ev.body)).toBe(200);
    await pool.query(`update events set data = data || '{"status":"published"}'::jsonb where id = $1`, [ev.body.id]);
    const ask = { eventId: ev.body.id, objective: 'sales', audience: { country: 'HT', cities: ['Jacmel'], interests: [] }, placements: ['home', 'feed'], daily: 200, days: 5, method: 'moncash' };
    // budget trop petit ou sans emplacement : refusé
    expect((await call('POST', '/org/boosts', { ...ask, daily: 1 }, owner.token)).status).toBe(422);
    expect((await call('POST', '/org/boosts', { ...ask, placements: [] }, owner.token)).status).toBe(422);
    const est = await call('POST', '/org/boosts/estimate', ask, owner.token);
    expect(est.body).toMatchObject({ budget: 1000, impressions: 10000 });
    const b = await call('POST', '/org/boosts', ask, owner.token);
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect((await call('POST', `/admin/boosts/${b.body.id}/confirm`, {}, admin.token)).status).toBe(200);
    const serve = (city: string, ip: string, placement = 'home') => call('POST', '/ads/serve', { placement, country: 'HT', city, interests: [] }, undefined, ip);
    const mine = (r: Out) => (r.body.items as { id: string }[]).some((x) => x.id === b.body.id);
    expect(mine(await serve('Jacmel', '10.9.0.1'))).toBe(true);
    expect(mine(await serve('Jacmel', '10.9.0.1'))).toBe(true);
    expect(mine(await serve('Jacmel', '10.9.0.2', 'feed'))).toBe(true);
    expect(mine(await serve('Cap-Haïtien', '10.9.0.3'))).toBe(false);
    expect(mine(await serve('Jacmel', '10.9.0.4', 'explore'))).toBe(false);
    await call('POST', `/ads/${b.body.id}/click`, {}, undefined, '10.9.0.1');
    await call('POST', `/ads/${b.body.id}/click`, {}, undefined, '10.9.0.1');
    let mineList = (await call('GET', '/org/boosts', undefined, owner.token)).body[0];
    expect(mineList).toMatchObject({ state: 'active', impressions: 2, clicks: 1, spent: 0.2, budget: 1000, objective: 'sales' });
    // en pause : plus diffusée
    await call('POST', `/org/boosts/${b.body.id}/pause`, { paused: true }, owner.token);
    expect(mine(await serve('Jacmel', '10.9.0.5'))).toBe(false);
    // arrêt : 1000 payés, 0,2 dépensé → 999 de crédit (arrondi à la gourde), une seule fois
    const stop = await call('POST', `/org/boosts/${b.body.id}/stop`, {}, owner.token);
    expect(stop.body.credit).toBe(999);
    expect((await call('POST', `/org/boosts/${b.body.id}/stop`, {}, owner.token)).status).toBe(409);
    mineList = (await call('GET', '/org/boosts', undefined, owner.token)).body[0];
    expect(mineList.state).toBe('canceled');
    expect((await call('GET', '/boost/config', undefined, owner.token)).body.credit).toBe(999);
    // le crédit paie la campagne suivante en entier : elle démarre tout de suite
    const b2 = await call('POST', '/org/boosts', { ...ask, daily: 100, days: 3 }, owner.token);
    expect(b2.body).toMatchObject({ paid: true, credit: 300 });
    expect((await call('GET', '/boost/config', undefined, owner.token)).body.credit).toBe(699);
    expect(o.status).toBe(200);
  });
});
