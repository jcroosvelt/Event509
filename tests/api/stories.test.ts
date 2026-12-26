import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Stories (24 h, publiées par les organisations) et badge de fidélité (5 événements, 3 mois renouvelable). */
const DB = process.env.TEST_DATABASE_URL;
describe.skipIf(!DB)('stories et badge de fidélité', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  const tag = `st${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string, query: Record<string, string> = {}): Promise<Out> => {
    const o = (await handle({ method, path, query, body, authorization: token ? `Bearer ${token}` : undefined, ip: `10.9.${Math.floor(ipN / 250) % 250}.${(ipN++ % 250) + 1}` })) as Out;
    return o.status === 204 ? { ...o, status: 200 } : o;
  };
  const mk = async (n: string) => {
    const id = `u_${tag}${n}`;
    await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x','participant',$3, true)`, [id, `${id}@st.test`, JSON.stringify({ name: `Membre${n} Test${n}` })]);
    return { id, email: `${id}@st.test`, token: signToken(id) };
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
    await pool?.query(`delete from users where email like '%@st.test'`);
    await pool?.end();
  });
  const body = (title: string, price = 0) => ({
    ...eventBody(title),
    tickets: [{ id: 't1', name: 'Entrée', kind: price ? 'paid' : 'free', price, quota: 50, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: '2030-06-01T20:00:00', maxPerOrder: 6 }],
  });
  const eventBody = (title: string) => ({
    title, description: 'Description assez longue', start: '2030-06-01T20:00:00', end: '2030-06-01T23:00:00', currency: 'HTG', status: 'published', seated: false, maxPerPerson: 8,
    venue: { name: 'Salle', address: 'Rue 1', city: 'Port-au-Prince', country: 'HT' }, categories: ['music'], images: [], tags: [],
    tickets: [{ id: 't1', name: 'Entrée', kind: 'free', price: 0, quota: 20, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: '2030-06-01T20:00:00', maxPerOrder: 6 }],
  });

  it('story : seule l’organisation publie, visible par ses abonnés, vue, absente du fil normal, retirée après expiration', async () => {
    const org = await mk('o');
    const fan = await mk('f');
    const other = await mk('x');
    const o = await call('POST', '/auth/organizer', { orgName: `Org ${tag}`, country: 'HT' }, org.token);
    expect(o.status, JSON.stringify(o.body)).toBe(200);
    // un membre ne publie pas de story
    expect((await call('POST', '/posts', { body: 'hello', story: true }, fan.token)).status).toBeGreaterThanOrEqual(400);
    const st = await call('POST', '/posts', { body: 'Les portes ouvrent bientôt !', story: true, style: 'plain' }, org.token);
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    expect(st.body.kind).toBe('story');
    expect(Date.parse(st.body.expiresAt) - Date.now()).toBeGreaterThan(23 * 3600_000);
    // l'abonné voit la story (anneau non vu), pas celui qui ne suit pas
    await call('POST', `/orgs/${o.body.organizerId}/follow`, {}, fan.token);
    const mine = await call('GET', '/stories', undefined, fan.token);
    expect(mine.status).toBe(200);
    expect(mine.body.groups).toHaveLength(1);
    expect(mine.body.groups[0].seen).toBe(false);
    expect(mine.body.groups[0].items[0].body).toBe('Les portes ouvrent bientôt !');
    expect((await call('GET', '/stories', undefined, other.token)).body.groups).toHaveLength(0);
    // vue : l'anneau passe à « vu »
    expect((await call('POST', `/stories/${st.body.id}/view`, {}, fan.token)).status).toBe(200);
    expect((await call('GET', '/stories', undefined, fan.token)).body.groups[0].seen).toBe(true);
    // la story n'apparaît ni dans les publications de l'organisation ni dans le fil, et n'accepte pas de commentaires
    expect((await call('GET', `/organizers/${o.body.organizerId}/posts`)).body.items).toHaveLength(0);
    const feed = await call('GET', '/me/feed', undefined, fan.token);
    expect(feed.body.items.filter((i: { type: string }) => i.type === 'post')).toHaveLength(0);
    expect((await call('POST', `/posts/${st.body.id}/comments`, { body: 'top' }, fan.token)).status).toBe(404);
    // page publique de l'organisation
    expect((await call('GET', `/organizers/${o.body.organizerId}/stories`)).body.groups).toHaveLength(1);
    // expirée : plus visible nulle part
    await pool.query(`update posts set expires_at = now() - interval '1 minute' where id = $1`, [st.body.id]);
    expect((await call('GET', '/stories', undefined, fan.token)).body.groups).toHaveLength(0);
    expect((await call('GET', `/organizers/${o.body.organizerId}/stories`)).body.groups).toHaveLength(0);
  });

  it('une seule publication dans le fil et en story ; « j’aime » sur une story', async () => {
    const org = await mk('bo');
    const fan = await mk('bf');
    const o = await call('POST', '/auth/organizer', { orgName: `OrgB ${tag}`, country: 'HT' }, org.token);
    await call('POST', `/orgs/${o.body.organizerId}/follow`, {}, fan.token);
    const both = await call('POST', '/posts', { body: `Deux ${tag}`, story: true, post: true }, org.token);
    expect(both.status, JSON.stringify(both.body)).toBe(200);
    expect(both.body.kind).toBe('post');
    expect((await call('GET', `/organizers/${o.body.organizerId}/posts`)).body.items).toHaveLength(1);
    expect((await call('GET', '/stories', undefined, fan.token)).body.groups[0].items[0].id).toBe(both.body.id);
    // après 24 h : plus en story, toujours dans les publications
    await pool.query(`update posts set expires_at = now() - interval '1 minute' where id = $1`, [both.body.id]);
    expect((await call('GET', '/stories', undefined, fan.token)).body.groups).toHaveLength(0);
    expect((await call('GET', `/organizers/${o.body.organizerId}/posts`)).body.items).toHaveLength(1);
    const st = await call('POST', '/posts', { body: `Story ${tag}`, story: true }, org.token);
    const like = await call('POST', `/posts/${st.body.id}/like`, {}, fan.token);
    expect(like.body).toEqual({ liked: true, likes: 1 });
    expect((await call('GET', '/stories', undefined, fan.token)).body.groups[0].items[0].liked).toBe(true);
    expect((await call('DELETE', `/posts/${st.body.id}/like`, undefined, fan.token)).body).toEqual({ liked: false, likes: 0 });
  });

  it('badge Fidèle : 5 événements où l’on est entré, 3 mois à partir de la dernière entrée, renouvelable', async () => {
    const org = await mk('p');
    const buyer = await mk('b');
    const o = await call('POST', '/auth/organizer', { orgName: `Org2 ${tag}`, country: 'HT' }, org.token);
    await pool.query(`update organizers set data = data || '{"verified": true}'::jsonb where id = $1`, [o.body.organizerId]);
    expect((await call('GET', '/me/loyalty', undefined, buyer.token)).body).toMatchObject({ needed: 5, count: 0, active: false, remaining: 5 });
    for (let i = 0; i < 5; i++) {
      const ev = await call('PUT', '/org/events', eventBody(`Fête ${i} ${tag}`), org.token);
      expect(ev.status, JSON.stringify(ev.body)).toBe(200);
      const order = await call('POST', '/orders', { eventId: ev.body.id, items: [{ ticketTypeId: 't1', qty: 1 }], method: 'card', currency: 'HTG', buyer: { name: 'Marie J', email: buyer.email } }, buyer.token);
      expect(order.status, JSON.stringify(order.body)).toBe(200);
    }
    const tks = (await call('GET', '/me/tickets', undefined, buyer.token)).body as { code: string; eventId: string }[];
    expect(tks).toHaveLength(5);
    // 4 entrées : pas encore de badge
    for (const t of tks.slice(0, 4)) expect((await call('POST', '/org/checkin', { code: t.code, eventId: t.eventId }, org.token)).body.ok).toBe(true);
    expect((await call('GET', '/me/loyalty', undefined, buyer.token)).body).toMatchObject({ count: 4, active: false, remaining: 1 });
    expect((await call('POST', '/org/checkin', { code: tks[4]!.code, eventId: tks[4]!.eventId }, org.token)).body.ok).toBe(true);
    const on = (await call('GET', '/me/loyalty', undefined, buyer.token)).body;
    expect(on).toMatchObject({ count: 5, active: true });
    expect(on.daysLeft).toBeGreaterThan(85);
    // jamais à vie : sans nouvelle entrée pendant plus de 3 mois, le badge s'arrête
    await pool.query(`update tickets t set checked_in_at = now() - interval '100 days' from orders o where o.id = t.order_id and o.user_id = $1`, [buyer.id]);
    expect((await call('GET', '/me/loyalty', undefined, buyer.token)).body).toMatchObject({ count: 5, active: false, until: null });
    // un événement de plus le renouvelle pour 3 mois
    const again = tks[0]!;
    await pool.query(`update tickets set status = 'valid', checked_in_at = null where code = $1`, [again.code]);
    expect((await call('POST', '/org/checkin', { code: again.code, eventId: again.eventId }, org.token)).body.ok).toBe(true);
    expect((await call('GET', '/me/loyalty', undefined, buyer.token)).body).toMatchObject({ count: 5, active: true });

    // Avantage : le Fidèle peut publier une story pour un événement où il a un billet ; un membre sans badge non
    const stranger = await mk('z');
    expect((await call('POST', '/posts', { body: 'Hello', story: true, eventId: again.eventId }, stranger.token)).status).toBe(403);
    expect((await call('POST', '/posts', { body: 'Sans événement', story: true }, buyer.token)).status).toBe(422);
    const ms = await call('POST', '/posts', { body: 'Quelle ambiance !', story: true, eventId: again.eventId }, buyer.token);
    expect(ms.status, JSON.stringify(ms.body)).toBe(200);
    const evStories = await call('GET', `/events/${again.eventId}/stories`);
    expect(evStories.body.groups.some((g: { items: { body: string }[] }) => g.items.some((i) => i.body === 'Quelle ambiance !'))).toBe(true);

    // Avantage : un billet offert (payé par l'administration), un par période, jusqu'à 2 500 HTG, sans place numérotée
    const costly = await call('PUT', '/org/events', body(`Cher ${tag}`, 5000), org.token);
    const cheap = await call('PUT', '/org/events', body(`Doux ${tag}`, 1000), org.token);
    expect((await call('POST', '/me/loyalty/gift', { eventId: costly.body.id, ticketTypeId: 't1' }, stranger.token)).status).toBe(409);
    expect((await call('POST', '/me/loyalty/gift', { eventId: costly.body.id, ticketTypeId: 't1' }, buyer.token)).body.code).toBe('gift_cap');
    expect((await call('GET', '/me/loyalty', undefined, buyer.token)).body.gift).toMatchObject({ available: true, maxHTG: 2500 });
    const g = await call('POST', '/me/loyalty/gift', { eventId: cheap.body.id, ticketTypeId: 't1' }, buyer.token);
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    expect(((await call('GET', '/me/tickets', undefined, buyer.token)).body as { eventId: string }[]).some((t) => t.eventId === cheap.body.id)).toBe(true);
    // la place compte comme vendue (l'organisateur est crédité) ; un seul billet offert par période
    expect((await pool.query(`select data->'tickets'->0->>'sold' as sold from events where id = $1`, [cheap.body.id])).rows[0].sold).toBe('1');
    expect((await call('POST', '/me/loyalty/gift', { eventId: cheap.body.id, ticketTypeId: 't1' }, buyer.token)).status).toBe(409);
    expect((await call('GET', '/me/loyalty', undefined, buyer.token)).body.gift).toMatchObject({ available: false });
  });
});
