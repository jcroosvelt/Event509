import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activeTier, cleanTiers, withTierPrices } from '../../src/lib/pricing.js';

/** Tarifs dégressifs : règles, enregistrement contrôlé, prix calculé par le serveur à l'achat. */
describe('tarifs dégressifs : règles', () => {
  const tt = { price: 1500, sold: 0, tiers: [{ id: 'a', price: 1000, upTo: 100 }, { id: 'b', price: 1200, until: '2030-01-10T00:00:00' }] };
  it('le premier palier encore ouvert donne le prix ; sinon le prix normal', () => {
    expect(activeTier(tt, Date.parse('2030-01-01T00:00:00'))).toMatchObject({ price: 1000, left: 100 });
    expect(activeTier({ ...tt, sold: 99 }, Date.parse('2030-01-01T00:00:00'))).toMatchObject({ price: 1000, left: 1 });
    expect(activeTier({ ...tt, sold: 100 }, Date.parse('2030-01-01T00:00:00'))).toMatchObject({ price: 1200, left: undefined }); // palier 1 épuisé, palier 2 par date
    expect(activeTier({ ...tt, sold: 100 }, Date.parse('2030-02-01T00:00:00'))).toEqual({ tier: null, price: 1500 }); // tout est fini
    expect(activeTier({ price: 500, sold: 3 })).toEqual({ tier: null, price: 500 });
  });
  it('withTierPrices garde le prix normal et indique les billets restants', () => {
    const ev = withTierPrices({ tickets: [{ id: 't1', name: 'x', kind: 'paid', quota: 200, salesStart: '', salesEnd: '', maxPerOrder: 4, ...tt }] as never }, Date.parse('2030-01-01T00:00:00'));
    expect(ev.tickets[0]).toMatchObject({ price: 1000, regularPrice: 1500, tierLeft: 100 });
  });
  it('cleanTiers : contrôle des valeurs reçues', () => {
    expect(cleanTiers(undefined, 100)).toEqual({});
    expect(cleanTiers([{ price: 900, upTo: 50 }], 100).tiers).toEqual([{ id: 'p1', price: 900, upTo: 50 }]);
    for (const bad of [[{ price: -1, upTo: 5 }], [{ price: 10 }], [{ price: 10, upTo: 0 }], [{ price: 10, upTo: 101 }], [{ price: 10, until: 'pas une date' }], 'x', Array.from({ length: 6 }, () => ({ price: 1, upTo: 1 }))])
      expect(cleanTiers(bad, 100).error, JSON.stringify(bad)).toBeTruthy();
  });
});

const DB = process.env.TEST_DATABASE_URL;
describe.skipIf(!DB)('tarifs dégressifs : achat', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  const tag = `tr${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string): Promise<Out> => {
    const o = (await handle({ method, path, query: {}, body, authorization: token ? `Bearer ${token}` : undefined, ip: `10.9.${Math.floor(ipN / 250) % 250}.${(ipN++ % 250) + 1}` })) as Out;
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
    await pool?.query(`delete from users where email like '%@tiers.test'`);
    await pool?.end();
  });

  it('le serveur applique le palier en vigueur, refuse de dépasser les billets restants, puis passe au prix normal', async () => {
    const id = `u_${tag}`;
    await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x','participant',$3, true)`, [id, `${id}@tiers.test`, JSON.stringify({ name: 'Org Tiers' })]);
    const token = signToken(id);
    const o = await call('POST', '/auth/organizer', { orgName: `Org ${tag}`, country: 'HT' }, token);
    await pool.query(`update organizers set data = data || '{"verified": true}'::jsonb where id = $1`, [o.body.organizerId]);
    const ev = await call('PUT', '/org/events', {
      title: `Fête ${tag}`, description: 'Description assez longue', start: '2030-06-01T20:00:00', end: '2030-06-01T23:00:00', currency: 'HTG', status: 'published', seated: false, maxPerPerson: 8,
      venue: { name: 'Salle', address: 'Rue 1', city: 'Port-au-Prince', country: 'HT' }, categories: ['music'], images: [], tags: [],
      tickets: [{ id: 't1', name: 'Entrée', kind: 'paid', price: 1500, quota: 50, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: '2030-06-01T20:00:00', maxPerOrder: 4, tiers: [{ id: 'eb', price: 1000, upTo: 3 }] }],
    }, token);
    expect(ev.status, JSON.stringify(ev.body)).toBe(200);
    expect(ev.body.tickets[0].tiers).toEqual([{ id: 'eb', price: 1000, upTo: 3 }]);
    // enregistrement : paliers invalides refusés
    const bad = await call('PUT', '/org/events', { ...ev.body, tickets: [{ ...ev.body.tickets[0], tiers: [{ price: 5 }] }] }, token);
    expect(bad.status).toBe(422);
    const buy = (qty: number, n: number) => call('POST', '/orders', { eventId: ev.body.id, items: [{ ticketTypeId: 't1', qty, unitPrice: 1 }], method: 'card', currency: 'HTG', buyer: { name: `Acheteur ${n}`, email: `b${n}-${tag}@tiers.test` } }, token);
    // l'écran envoie n'importe quel prix : le serveur ignore et applique le palier (3 billets à 1 000)
    const a = await buy(2, 1);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.order.subtotal).toBe(2000);
    // il ne reste qu'1 billet à ce prix : 2 d'un coup sont refusés avec un message clair
    const tooMany = await buy(2, 2);
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.message).toMatch(/Il ne reste que 1 billet/);
    const last = await buy(1, 3);
    expect(last.body.order.subtotal).toBe(1000);
    // palier épuisé : prix normal
    const normal = await buy(1, 4);
    expect(normal.body.order.subtotal).toBe(1500);
    // la fiche publique annonce le prix normal après le palier
    const pub = await call('GET', `/events/${ev.body.id}`);
    expect(pub.body.tickets[0]).toMatchObject({ price: 1500, sold: 4 });
  });
});
