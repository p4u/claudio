import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test, expect } from '@playwright/test';
import { startServer } from '../fixtures/server.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv?.stop(); });

const card = (page, sid) => page.locator(`[data-testid="session-card"][data-sid="${sid}"]`);
const SHOTS = path.join(os.homedir(), '.cache/claudio/web-ui/shots/compose-lib');

test('the rail marks the session of the focused pane, and the ones on screen', async ({ page }) => {
  const a = await srv.spawn(srv.dirs.a);
  const b = await srv.spawn(srv.dirs.b);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(srv.url);
  await card(page, a).click();
  await expect(card(page, a)).toHaveAttribute('aria-current', 'true');
  await card(page, b).click();
  await expect(card(page, b)).toHaveAttribute('aria-current', 'true');
  await expect(card(page, a)).not.toHaveAttribute('aria-current', 'true');
  await page.mouse.move(700, 450);
  await page.waitForTimeout(300);
  const style = (el) => el.evaluate((e) => { const c = getComputedStyle(e); return { img: c.backgroundImage, bg: c.backgroundColor, outline: c.outlineStyle, ow: c.outlineWidth, h: e.getBoundingClientRect().height }; });
  const picked = await style(card(page, b));
  // the first background layer is the edge bar: Phosphor on the picked card, transparent elsewhere
  // (the second is the activity tint)
  const EDGE_NONE = 'linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0))';
  expect(picked.img.startsWith('linear-gradient(rgb(0, 216, 146), rgb(0, 216, 146))')).toBe(true);
  expect(picked.outline).toBe('solid');
  expect(picked.ow).toBe('1px');
  expect(picked.bg).toBe('rgb(31, 33, 36)'); // Graphite
  const other = await style(card(page, a));
  expect(other.img.startsWith(EDGE_NONE)).toBe(true);
  expect(other.h).toBe(picked.h); // rows keep their height
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.locator('[data-testid="rail"]').screenshot({ path: path.join(SHOTS, 'rail-picked.png') });
});

test('the sort tabs regroup the rail, and the choice survives a reload', async ({ page }) => {
  const a = await srv.spawn(srv.dirs.a);
  await page.goto(srv.url);
  const rail = page.locator('[data-testid="rail"]');
  await expect(card(page, a)).toHaveAttribute('data-heat', /^(live|hot)$/);
  await expect(page.getByTestId('rail-sort-host')).toHaveAttribute('aria-selected', 'true');
  for (const mode of ['recent', 'status', 'project']) {
    await page.getByTestId(`rail-sort-${mode}`).click();
    await expect(rail).toHaveAttribute('data-sort', mode);
    await expect(card(page, a)).toBeVisible();
  }
  await page.getByTestId('rail-sort-recent').click();
  await expect(page.locator('[data-testid="rail-group"][data-group="now"], [data-testid="rail-group"][data-group="hour"]').first()).toBeVisible();
  await page.reload();
  await expect(rail).toHaveAttribute('data-sort', 'recent');
  await expect(page.getByTestId('rail-sort-recent')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('rail-sort-host').click();
  await expect(rail).toHaveAttribute('data-sort', 'host');
});
