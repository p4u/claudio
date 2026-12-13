import { test, expect } from '@playwright/test';
import { startServer } from '../fixtures/server.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv?.stop(); });
test.afterEach(async () => { await srv.reset(); });

const pane = (page) => page.locator('[data-testid="pane"][data-pane="0"]');

async function open(page, lines = 0, settings = null) {
  await page.setViewportSize({ width: 1200, height: 800 });
  if (settings) await page.addInitScript((s) => localStorage.setItem('claudio.settings', JSON.stringify(s)), settings);
  const sid = await srv.spawn(srv.dirs.a);
  await page.goto(srv.url);
  await page.locator(`[data-testid="session-card"][data-sid="${sid}"]`).click();
  const term = pane(page).getByTestId('terminal');
  await expect(term).toContainText('FAKE_CLAUDE_BANNER');
  await term.click();
  for (let i = 1; i <= lines; i++) { await page.keyboard.type(`x${i}`); await page.keyboard.press('Enter'); }
  if (lines) await expect(term).toContainText(`line:x${lines}`);
  return { sid, term };
}

const firstRow = (page) => pane(page).locator('.xterm-rows > div').first();

test('the rail: hidden with nothing to scroll, the scrollbar of the scrollback, never over the text', async ({ page }) => {
  const { term } = await open(page);
  const rail = pane(page).getByTestId('scroll-rail');
  await expect(rail).toHaveAttribute('data-hidden', 'true');
  for (let i = 1; i <= 50; i++) { await page.keyboard.type(`x${i}`); await page.keyboard.press('Enter'); }
  await expect(rail).toHaveAttribute('data-mode', 'buffer');
  await expect(rail).toHaveAttribute('data-hidden', 'false');
  const clear = await page.evaluate(() => {
    const p = document.querySelector('[data-testid="pane"][data-pane="0"]');
    const row = p.querySelector('.xterm-rows > div').getBoundingClientRect();
    return p.querySelector('[data-testid="scroll-rail"]').getBoundingClientRect().left >= row.right - 0.5;
  });
  expect(clear).toBe(true);

  // A notch moves three lines (the default speed); "latest" says how far down the end is.
  const box = await term.boundingBox();
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.wheel(0, -100);
  await expect(pane(page).getByTestId('scroll-latest')).toHaveText(/3 lines below/i);

  // The thumb dragged to the top shows the banner; "latest" goes back down.
  const thumb = await pane(page).getByTestId('scroll-thumb').boundingBox();
  await page.mouse.move(thumb.x + 4, thumb.y + 4);
  await page.mouse.down();
  await page.mouse.move(thumb.x + 4, thumb.y - 2000, { steps: 4 });
  await page.mouse.up();
  await expect(firstRow(page)).toContainText('FAKE_CLAUDE_BANNER');
  await pane(page).getByTestId('scroll-latest').click();
  await expect(pane(page).getByTestId('scroll-latest')).toHaveCount(0);
  await expect(term).toContainText('line:x50');
});

test('the scrollback is still there after a reload', async ({ page }) => {
  await open(page, 50);
  await page.reload();
  await expect(pane(page).getByTestId('terminal')).toContainText('line:x50');
  await pane(page).getByTestId('scroll-top').click();
  await expect(firstRow(page)).toContainText('FAKE_CLAUDE_BANNER');
});

test('an app that reads the mouse gets wheel reports at the set speed, and page and end keys', async ({ page }) => {
  const { term } = await open(page, 0, { scrollSpeed: 5 });
  await page.keyboard.type('altmouse');
  await page.keyboard.press('Enter');
  await expect(term).toContainText('ALT_MOUSE_ON');
  const rail = pane(page).getByTestId('scroll-rail');
  await expect(rail).toHaveAttribute('data-mode', 'app');
  await expect(pane(page).getByTestId('scroll-thumb')).toHaveAttribute('data-lever', 'true');

  const box = await term.boundingBox();
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.wheel(0, -100);
  await expect(pane(page).getByTestId('scroll-latest')).toBeVisible();
  await pane(page).getByTestId('scroll-bottom').click();
  await expect(pane(page).getByTestId('scroll-latest')).toHaveCount(0);
  await term.click();
  await page.keyboard.press('Shift+PageUp');
  await page.keyboard.press('Enter');
  await srv.waitFor(() => srv.inputLog(srv.dirs.a).split('\n').length > 2, 'the reports line');
  const line = srv.inputLog(srv.dirs.a).split('\n')[1];
  expect(line.match(/\x1b\[<64;\d+;\d+M/g)).toHaveLength(5);
  expect(line).toContain('\x1b[1;5F'); // Ctrl+End: to the bottom
  expect(line.endsWith('\x1b[5~')).toBe(true); // Shift+PageUp pages the app
});

test('the scrollbar setting turns the rail off, and back on with a thumb at once', async ({ page }) => {
  await open(page, 50, { scrollbar: 'off' });
  await expect(pane(page).getByTestId('scroll-rail')).toHaveCount(0);
  await page.evaluate(async () => (await import('/app/settings.js')).updateSettings({ scrollbar: 'always' }));
  const thumb = pane(page).getByTestId('scroll-thumb');
  await expect(thumb).toBeVisible();
  expect((await thumb.boundingBox()).height).toBeGreaterThan(10);
});
