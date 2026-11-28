import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

/** Audit : appelle chaque route sans connexion et liste celles qui répondent « 2xx » (elles doivent toutes être publiques). */
const DB = process.env.TEST_DATABASE_URL;
describe.skipIf(!DB)('scan anonyme', () => {
  it('liste des routes ouvertes sans connexion', async () => {
    process.env.DATABASE_URL = DB;
    process.env.JWT_SECRET = 'q'.repeat(40);
    delete process.env.VERCEL_ENV;
    const { handle } = await import('../../api/_lib/handler.js');
    const src = readFileSync('api/_lib/routes.ts', 'utf8') + readFileSync('api/_lib/social.ts', 'utf8') + readFileSync('api/_lib/community.ts', 'utf8') + readFileSync('api/_lib/posts.ts', 'utf8') + readFileSync('api/_lib/media.ts', 'utf8');
    const routes = [...src.matchAll(/\[\s*'(GET|POST|PUT|PATCH|DELETE)'\s*,\s*'(\/[^']*)'/g)].map((m) => [m[1]!, m[2]!] as const);
    const open: string[] = [];
    let i = 0;
    for (const [method, path] of routes) {
      const p = path.replace(/:[a-zA-Z]+/g, 'x');
      const o = (await handle({ method, path: p, query: {}, body: {}, ip: `10.99.${Math.floor(i / 250) % 250}.${(i++ % 250) + 1}` })) as { status: number };
      if (o.status < 400) open.push(`${method} ${path} -> ${o.status}`);
    }
    // Seules ces routes sont publiques par conception ; toute nouvelle route ouverte sans connexion fait échouer ce test
    const allowed = ['GET /health', 'GET /bootstrap', 'GET /invites/:token', 'POST /promo/validate', 'POST /pay/webhook', 'GET /seo/robots', 'GET /seo/sitemap', 'GET /og', 'GET /resale', 'GET /geo', 'GET /legal'];
    expect(routes.length).toBeGreaterThan(150);
    expect(open.map((x) => x.split(' -> ')[0]).filter((x) => !allowed.includes(x!))).toEqual([]);
  });
});
