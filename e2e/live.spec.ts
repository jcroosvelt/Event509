import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { isMobile } from './helpers';

/** Direct en ligne : page de l'événement → lecteur, commandes, chat, réglages. Le flux est un petit HLS local (VP9/Opus). */
const SLUG = 'ayiti-tech-summit';
const video = (page: Page) => page.locator('video');

test.beforeEach(async ({ page }) => {
  await page.route('https://video.example.com/live/*', async (route) => {
    const path = `e2e/fixtures/live/${new URL(route.request().url()).pathname.split('/').pop()}`;
    const range = /bytes=(\d+)-(\d+)/.exec(route.request().headers().range ?? '');
    const { readFileSync } = await import('node:fs');
    const body = readFileSync(path);
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    const contentType = path.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4';
    if (!range) return route.fulfill({ body, contentType, headers: cors });
    const [a, b] = [Number(range[1]), Number(range[2])];
    return route.fulfill({ status: 206, body: body.subarray(a, b + 1), contentType, headers: { ...cors, 'content-range': `bytes ${a}-${b}/${body.length}` } });
  });
});

test('du bouton « Regarder le live » au lecteur, avec commandes, qualité et retour au direct', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`/e/${SLUG}`);
  await expect(page.getByText('128 personnes regardent')).toBeVisible();
  await page.getByRole('link', { name: 'Regarder le live' }).click();
  await expect(page).toHaveURL(new RegExp(`/direct/${SLUG}`));
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 20_000 }).toBeGreaterThan(20);
  const player = page.getByRole('region', { name: 'Lecteur vidéo' });
  const show = async () => { await player.focus(); };
  await show();
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await show();
  await expect(page.getByRole('button', { name: /Revenir au direct/ })).toBeVisible();
  await page.getByRole('button', { name: /Revenir au direct/ }).click();
  await expect(player.getByRole('button', { name: 'En direct' })).toBeDisabled();
  await page.keyboard.press('k');
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await page.getByRole('button', { name: 'Réglages' }).click();
  await page.getByRole('menuitem', { name: /Qualité/ }).click();
  await page.getByRole('menuitemradio', { name: /180p · Économie de données/ }).click();
  await page.getByRole('button', { name: 'Réglages' }).click();
  await expect(page.getByRole('menuitem', { name: /Qualité/ })).toContainText('180p');
  await page.getByRole('menuitem', { name: /Vitesse/ }).click();
  await page.getByRole('menuitemradio', { name: '×1.5' }).click();
  expect(await video(page).evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(1.5);
  expect(errors).toEqual([]);
});

test('chat, réactions et réglages de l’organisateur', async ({ page }) => {
  await page.goto(`/direct/${SLUG}`);
  await expect(page.getByText('Bienvenue dans le direct !')).toBeVisible();
  await page.getByLabel('Votre message').fill('Bonsoir tout le monde');
  await page.getByRole('button', { name: 'Envoyer' }).click();
  const mine = page.getByRole('listitem').filter({ hasText: 'Bonsoir tout le monde' });
  await expect(mine).toHaveCount(1);
  await page.getByRole('button', { name: 'Réagir avec 🔥' }).click();
  await expect(page.getByRole('button', { name: 'Réagir avec 🔥' })).toContainText('1');
  await mine.getByRole('button', { name: /Options du message/ }).click();
  await mine.getByRole('button', { name: 'Supprimer' }).click();
  await expect(mine).toHaveCount(0);
  await page.getByRole('button', { name: 'Régler le direct' }).click();
  await page.getByRole('button', { name: 'Afficher les réglages de diffusion' }).click();
  await expect(page.getByText('rtmps://demo.example.com/live/')).toBeVisible();
  await expect(page.getByText('cle-de-demonstration')).toHaveCount(0);
  await page.getByRole('button', { name: 'Afficher Clé de flux' }).click();
  await expect(page.getByText('cle-de-demonstration')).toBeVisible();
  await page.getByLabel('Message épinglé').fill('Posez vos questions');
  await page.getByRole('button', { name: 'Épingler' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('region', { name: 'Chat en direct' }).getByText('Posez vos questions')).toBeVisible();
});

test('page du direct : accessible, sans débordement, politique de sécurité propre à la page', async ({ page }) => {
  const res = await page.goto(`/direct/${SLUG}`);
  expect(res!.headers()['content-security-policy']).toContain('https://www.youtube-nocookie.com');
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
  await expect(page.getByText('Bienvenue dans le direct !')).toBeVisible();
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThan(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  if (isMobile(page)) expect(await page.getByLabel('Votre message').boundingBox().then((b) => b!.y + b!.height)).toBeLessThanOrEqual(page.viewportSize()!.height);
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? '')).map((v) => `${v.id} ${v.nodes[0]?.target}`)).toEqual([]);
  const other = await page.request.get('/explorer');
  expect(other.headers()['content-security-policy']).not.toContain('youtube');
});
