import { test, expect } from '@playwright/test';
import { gotoApp } from './helpers.js';

// Mythische (Tier 5) und göttliche (Tier 6) Sieganimationen: jede startet,
// füllt das Overlay mit Teilchen und räumt es danach wieder ab.
const EPIC = ['hyperjump', 'aurora', 'coronation', 'supernova', 'grandfinale', 'eruption', 'lasershow', 'clockwork', 'kaleido', 'heavensgate',
  'origami', 'atom', 'planets', 'bloodmoon', 'glitch', 'samurai', 'bigbang', 'elements', 'ragnarok', 'crystal'];

for (const id of EPIC) {
  test(`Sieganimation ${id}: läuft an und verschwindet wieder`, async ({ page }) => {
    await gotoApp(page);
    await page.evaluate((id) => window.__cns.previewWinFx(id), id);
    const fx = page.locator(`.winfx.fx-${id}`);
    await expect(fx).toBeVisible();
    expect(await fx.locator('i').count()).toBeGreaterThan(20);
    await expect(fx).toHaveCount(0, { timeout: 8000 });
  });
}

// Gemeldet: „manche Sieganimationen starten verzögert" — der Ton lief schon, zu
// sehen war bis zu 1 s nichts. Kurz nach dem Start muss etwas im Bild sein.
test('Sieganimationen zeigen sofort etwas (kein Leerlauf am Anfang)', async ({ page }) => {
  await gotoApp(page);
  const late = await page.evaluate(async (ids) => {
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    const out = [];
    for (const id of ids) {
      window.__cns.previewWinFx(id);
      await frame(); await frame();
      const el = document.querySelector('.winfx');
      const anims = el.getAnimations({ subtree: true });
      for (const a of anims) { a.pause(); a.currentTime += 250; }
      const seen = (cs, r) => +cs.opacity > 0.2 && r.width > 1 && r.height > 1 && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;
      const n = [...el.querySelectorAll('i')].filter((i) => seen(getComputedStyle(i), i.getBoundingClientRect())).length;
      const big = ['::before', '::after'].some((p) => { const c = getComputedStyle(el, p); return c.content !== 'none' && +c.opacity > 0.2; });
      if (!n && !big) out.push(id);
    }
    return out;
  }, EPIC);
  expect(late).toEqual([]);
});
test('Glitch-Apokalypse: der Pokal steht nach einer halben Sekunde', async ({ page }) => {
  await gotoApp(page);
  const op = await page.evaluate(async () => {
    window.__cns.previewWinFx('glitch');
    await new Promise((r) => requestAnimationFrame(r));
    const el = document.querySelector('.winfx');
    for (const a of el.getAnimations({ subtree: true })) { a.pause(); a.currentTime = 500; }
    const t = el.querySelector('i.k3'); return [+getComputedStyle(t).opacity, t.getBoundingClientRect().height];
  });
  expect(op[0]).toBeGreaterThan(0.9);
  expect(op[1]).toBeGreaterThan(80);
});
