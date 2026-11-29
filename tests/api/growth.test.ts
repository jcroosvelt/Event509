import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Parrainage récompensé, rapport après événement, détection de fraude à la carte. */
const DB = process.env.TEST_DATABASE_URL;
describe.skipIf(!DB)('parrainage, rapport, fraude', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  const tag = `gr${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string, query: Record<string, string> = {}, ip?: string): Promise<Out> => {
    const o = (await handle({ method, path, query, body, authorization: token ? `Bearer ${token}` : undefined, ip: ip ?? `10.11.${Math.floor(ipN / 250) % 250}.${(ipN++ % 250) + 1}` })) as Out;
    return o.status === 204 ? { ...o, status: 200 } : o;
  };
  const mk = async (n: string, role = 'participant') => {
    const id = `u_${tag}${n}`;
    await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x',$3,$4, true)`, [id, `${id}@gr.test`, role, JSON.stringify({ name: `Membre${n} Test${n}` })]);
    return { id, email: `${id}@gr.test`, token: signToken(id) };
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
    await pool?.query(`delete from users where email like '%@gr.test'`);
    await pool?.end();
  });
  const body = (title: string, price = 0) => ({
    title, description: 'Description assez longue', start: '2030-06-01T20:00:00', end: '2030-06-01T23:00:00', currency: 'HTG', status: 'published', seated: false, maxPerPerson: 8,
    venue: { name: 'Salle', address: 'Rue 1', city: 'Port-au-Prince', country: 'HT' }, categories: ['music'], images: [], tags: [],
    tickets: [{ id: 't1', name: 'Entrée', kind: price ? 'paid' : 'free', price, quota: 200, sold: 0, salesStart: '2026-01-01T00:00:00', salesEnd: '2030-06-01T20:00:00', maxPerOrder: 6 }],
  });
  const orgSetup = async (n: string) => {
    const org = await mk(n);
    const o = await call('POST', '/auth/organizer', { orgName: `Org ${tag}${n}`, country: 'HT' }, org.token);
    await pool.query(`update organizers set data = data || '{"verified": true}'::jsonb where id = $1`, [o.body.organizerId]);
    return org;
  };

  it('parrainage : code, rattachement unique, récompense à la première entrée réelle, rapport après événement', async () => {
    const org = await orgSetup('o');
    const godfather = await mk('p');
    const newbie = await mk('n');
    const ev = await call('PUT', '/org/events', body(`Fête ${tag}`), org.token);
    expect(ev.status, JSON.stringify(ev.body)).toBe(200);
    const mine = await call('GET', '/me/referral', undefined, godfather.token);
    expect(mine.body.code).toMatch(/^[A-Z2-9]{6}$/);
    expect((await call('GET', '/me/referral', undefined, godfather.token)).body.code).toBe(mine.body.code);
    // soi-même, code inconnu : refusés
    expect((await call('POST', '/me/referral/claim', { code: mine.body.code }, godfather.token)).status).toBe(409);
    expect((await call('POST', '/me/referral/claim', { code: 'ZZZZZZ' }, newbie.token)).status).toBe(409);
    expect((await call('POST', '/me/referral/claim', { code: mine.body.code.toLowerCase() }, newbie.token)).status).toBe(200);
    expect((await call('POST', '/me/referral/claim', { code: mine.body.code }, newbie.token)).status).toBe(409);
    const order = await call('POST', '/orders', { eventId: ev.body.id, items: [{ ticketTypeId: 't1', qty: 2 }], method: 'card', currency: 'HTG', buyer: { name: 'Nouveau', email: newbie.email } }, newbie.token);
    expect(order.status, JSON.stringify(order.body)).toBe(200);
    const tks = (await call('GET', '/me/tickets', undefined, newbie.token)).body as { code: string; eventId: string }[];
    expect((await call('POST', '/org/checkin', { code: tks[0]!.code, eventId: ev.body.id }, org.token)).body.ok).toBe(true);
    expect((await call('POST', '/org/checkin', { code: tks[1]!.code, eventId: ev.body.id }, org.token)).body.ok).toBe(true);
    // un événement gratuit ne donne aucun crédit au parrain
    expect((await call('GET', '/me/referral', undefined, godfather.token)).body).toMatchObject({ invited: 1, paid: 0, credit: 0 });
    // rapport après événement : seulement l'organisation, avec les bons chiffres
    expect((await call('GET', `/org/events/${ev.body.id}/report`, undefined, newbie.token)).status).toBeGreaterThanOrEqual(401);
    const rep = await call('GET', `/org/events/${ev.body.id}/report`, undefined, org.token);
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.sales).toMatchObject({ orders: 1, tickets: 2, buyers: 1, returningBuyers: 0 });
    expect(rep.body.attendance).toMatchObject({ tickets: 2, entered: 2, noShow: 0, rate: 1 });
    expect(rep.body.attendance.peakCount).toBe(2);
    expect(rep.body.community).toMatchObject({ ratings: 0, comments: 0 });
  });

  it('crédit de parrainage : 3 invités qui ont payé = 1 000 HTG, 10 = 5 000 HTG, dépensé sur les billets, rendu si le paiement est abandonné', async () => {
    const org = await orgSetup('c');
    const godfather = await mk('g');
    const paidEv = await call('PUT', '/org/events', { ...body(`Payante ${tag}c`, 1000), refundDays: 0 }, org.token);
    expect(paidEv.status, JSON.stringify(paidEv.body)).toBe(200);
    const code = (await call('GET', '/me/referral', undefined, godfather.token)).body.code as string;
    const invite = async (n: number, pay: boolean) => {
      const u = await mk(`i${n}`);
      expect((await call('POST', '/me/referral/claim', { code }, u.token)).status).toBe(200);
      if (pay) {
        const o = await call('POST', '/orders', { eventId: paidEv.body.id, items: [{ ticketTypeId: 't1', qty: 1 }], method: 'card', currency: 'HTG', buyer: { name: 'Ami', email: u.email } }, u.token);
        expect(o.status, JSON.stringify(o.body)).toBe(200);
      }
      return u;
    };
    // un invité qui n'a payé que depuis peu ne compte pas encore (délai de 3 jours)
    await invite(0, true);
    await invite(1, true);
    await invite(2, true);
    expect((await call('GET', '/me/referral', undefined, godfather.token)).body).toMatchObject({ invited: 3, paid: 0, credit: 0 });
    // Tant que l'événement n'a pas eu lieu et que la période de remboursement est ouverte, l'invité ne compte pas (payer puis se faire rembourser)
    await pool.query(`update orders set created_at = now() - interval '4 days' where user_id in (select referred_id from referrals where referrer_id = $1)`, [godfather.id]);
    const openWindow = await pool.query(`update events set data = jsonb_set(data, '{refundDays}', '7'::jsonb) where id = $1`, [paidEv.body.id]);
    expect(openWindow.rowCount).toBe(1);
    expect((await call('GET', '/me/referral', undefined, godfather.token)).body).toMatchObject({ paid: 0, credit: 0 });
    // fenêtre de remboursement close (l'événement a eu lieu)
    await pool.query(`update events set start_at = now() - interval '1 day' where id = $1`, [paidEv.body.id]);
    expect((await call('GET', '/me/referral', undefined, godfather.token)).body).toMatchObject({ paid: 3, credit: 1000 });
    // idempotent
    expect((await call('GET', '/me/referral', undefined, godfather.token)).body.credit).toBe(1000);
    // 7 invités de plus (dont un qui n'a rien payé) : 10 invités qui ont payé = 5 000 HTG au total
    await invite(3, false);
    for (let i = 4; i < 11; i++) await invite(i, true);
    await pool.query(`update events set start_at = now() - interval '1 day' where id = $1`, [paidEv.body.id]); // chaque vente réécrit la date : on la remet dans le passé
    await pool.query(`update orders set created_at = now() - interval '4 days' where user_id in (select referred_id from referrals where referrer_id = $1)`, [godfather.id]);
    expect((await call('GET', '/me/referral', undefined, godfather.token)).body).toMatchObject({ invited: 11, paid: 10, credit: 5000 });
    // le crédit paie des billets (EVENT509 paie : le prix du billet reste crédité à l'organisateur)
    const spend = await call('POST', '/orders', { eventId: paidEv.body.id, items: [{ ticketTypeId: 't1', qty: 1 }], method: 'card', currency: 'HTG', useCredit: true, buyer: { name: 'Parrain', email: godfather.email } }, godfather.token);
    expect(spend.status, JSON.stringify(spend.body)).toBe(200);
    const o = spend.body.order ?? spend.body;
    expect(o.creditUsed).toBeGreaterThanOrEqual(1000);
    expect(o.total).toBe(0);
    expect(o.status).toBe('paid');
    expect((await call('GET', '/me/credit', undefined, godfather.token)).body.balance).toBe(5000 - o.creditUsed);
    // sans la case « utiliser mon crédit », rien n'est prélevé
    const keep = await call('POST', '/orders', { eventId: paidEv.body.id, items: [{ ticketTypeId: 't1', qty: 1 }], method: 'card', currency: 'HTG', buyer: { name: 'Parrain', email: godfather.email } }, godfather.token);
    expect((keep.body.order ?? keep.body).creditUsed).toBeUndefined();
    expect((await call('GET', '/me/credit', undefined, godfather.token)).body.balance).toBe(5000 - o.creditUsed);
  });

  it('fraude à la carte : risque moyen signalé à l’administration, risque élevé refusé ; aucune IP conservée', async () => {
    const org = await orgSetup('q');
    const admin = await mk('a', 'admin');
    const buyer = await mk('b');
    const ev = await call('PUT', '/org/events', body(`Payante ${tag}`, 500), org.token);
    expect(ev.status, JSON.stringify(ev.body)).toBe(200);
    const buy = (n: number) => call('POST', '/orders', { eventId: ev.body.id, items: [{ ticketTypeId: 't1', qty: 1 }], method: 'card', currency: 'HTG', buyer: { name: 'Test Fraude', email: `x${n}@mailinator.com` } }, buyer.token, {}, '203.0.113.9');
    const outs: number[] = [];
    for (let i = 0; i < 8; i++) outs.push((await buy(i)).status);
    // les premiers passent, puis le risque monte jusqu'au refus
    expect(outs[0]).toBe(200);
    expect(outs).toContain(403);
    const list = await call('GET', '/admin/fraud', undefined, admin.token);
    expect(list.status).toBe(200);
    const mine = list.body.filter((x: { userId: string }) => x.userId === buyer.id);
    expect(mine.some((x: { level: string }) => x.level === 'medium')).toBe(true);
    expect(mine.some((x: { level: string; blocked: boolean }) => x.level === 'high' && x.blocked)).toBe(true);
    expect((await call('GET', '/admin/fraud', undefined, buyer.token)).status).toBeGreaterThanOrEqual(401);
    // l'adresse IP n'est jamais stockée
    const raw = JSON.stringify((await pool.query(`select * from order_signals where user_id = $1`, [buyer.id])).rows);
    expect(raw).not.toContain('203.0.113.9');
    const one = mine[0];
    expect((await call('POST', `/admin/fraud/${one.id}/review`, {}, admin.token)).status).toBe(200);
    expect((await call('GET', '/admin/fraud', undefined, admin.token)).body.find((x: { id: string }) => x.id === one.id)).toBeUndefined();
  });
});

describe.skipIf(!DB)('support pour tous', () => {
  let pool: pg.Pool;
  let handle: typeof import('../../api/_lib/handler.js').handle;
  let signToken: typeof import('../../api/_lib/auth.js').signToken;
  const tag = `sp${Date.now()}`;
  let ipN = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Out = { status: number; body: any };
  const call = async (method: string, path: string, body?: unknown, token?: string): Promise<Out> => {
    const o = (await handle({ method, path, query: {}, body, authorization: token ? `Bearer ${token}` : undefined, ip: `10.12.${Math.floor(ipN / 250) % 250}.${(ipN++ % 250) + 1}` })) as Out;
    return o.status === 204 ? { ...o, status: 200 } : o;
  };
  const mk = async (n: string, role = 'participant') => {
    const id = `u_${tag}${n}`;
    await pool.query(`insert into users (id, email, password_hash, role, data, auth_complete) values ($1,$2,'x',$3,$4, true)`, [id, `${id}@sp.test`, role, JSON.stringify({ name: `Membre${n} Test${n}` })]);
    return { id, token: signToken(id) };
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
    await pool?.query(`delete from users where email like '%@sp.test'`);
    await pool?.end();
  });

  it('un acheteur écrit au support, l’administration répond, il voit la réponse ; un organisateur non vérifié aussi', async () => {
    const buyer = await mk('b');
    const other = await mk('o');
    const admin = await mk('a', 'admin');
    expect((await call('POST', '/me/support', { subject: 'x', body: 'court' })).status).toBe(401);
    const r = await call('POST', '/me/support', { subject: 'Billet introuvable', body: 'Je ne retrouve pas mon billet acheté hier.', category: 'other' }, buyer.token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // personne d'autre ne voit cette demande
    expect((await call('GET', `/me/support/${r.body.id}`, undefined, other.token)).status).toBe(404);
    expect((await call('GET', '/me/support', undefined, other.token)).body.tickets).toHaveLength(0);
    // l'administration la voit (sans organisation) et répond
    const inbox = await call('GET', '/admin/support', undefined, admin.token);
    const row = inbox.body.find((x: { id: string }) => x.id === r.body.id);
    expect(row).toMatchObject({ kind: 'member', priority: 'normal', status: 'open' });
    expect((await call('GET', '/admin/support', undefined, buyer.token)).status).toBeGreaterThanOrEqual(401);
    expect((await call('POST', `/admin/support/${r.body.id}/reply`, { body: 'Bonjour, regardez dans « Mes billets ».' }, admin.token)).status).toBe(200);
    const t = await call('GET', `/me/support/${r.body.id}`, undefined, buyer.token);
    expect(t.body.ticket.status).toBe('pending');
    expect(t.body.messages.map((m: { from: string }) => m.from)).toEqual(['member', 'admin']);
    // il répond et peut clore sa demande
    expect((await call('POST', `/me/support/${r.body.id}/reply`, { body: 'Merci, je l’ai retrouvé.' }, buyer.token)).status).toBe(200);
    expect((await call('POST', `/me/support/${r.body.id}/resolve`, {}, buyer.token)).status).toBe(200);
    // organisateur non vérifié : peut écrire (priorité normale)
    const org = await mk('g');
    const o = await call('POST', '/auth/organizer', { orgName: `Org ${tag}`, country: 'HT' }, org.token);
    expect(o.status).toBe(200);
    const orgT = await call('POST', '/org/support', { subject: 'Question versement', body: 'Quand puis-je demander mon versement ?', category: 'billing' }, org.token);
    expect(orgT.status, JSON.stringify(orgT.body)).toBe(200);
    expect((await call('GET', '/admin/support', undefined, admin.token)).body.find((x: { id: string }) => x.id === orgT.body.id)).toMatchObject({ kind: 'organizer', priority: 'normal' });
  });
});
