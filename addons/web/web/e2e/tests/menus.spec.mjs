// The session menu (right click), a session's terminals, the main menu, and the clipboard keys.
import { test, expect } from '@playwright/test';
import { startServer } from '../fixtures/server.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv?.stop(); });
test.afterEach(async () => { await srv.reset(); });

const card = (page, sid) => page.locator(`[data-testid="session-card"][data-sid="${sid}"]`);
const pane = (page, i = 0) => page.locator(`[data-testid="pane"][data-pane="${i}"]`);

async function openIn(page, sid) {
  await page.goto(srv.url);
  await card(page, sid).click();
  await expect(pane(page).getByTestId('terminal')).toContainText('FAKE_CLAUDE_BANNER');
}

// A key as the browser gets it from a real keyboard, with its editing command (paste, copy):
// Playwright's own key presses run no editing command.
async function realKey(page, { code, vk, key, modifiers, command }) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, key, code, ...(command ? { commands: [command] } : {}) });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, key, code });
  await cdp.detach();
}
const CTRL = 2, SHIFT = 8;
const ctrlV = (page) => realKey(page, { code: 'KeyV', vk: 86, key: 'v', modifiers: CTRL, command: 'paste' });
const ctrlC = (page, shift = false) => realKey(page, { code: 'KeyC', vk: 67, key: shift ? 'C' : 'c', modifiers: CTRL | (shift ? SHIFT : 0), command: 'copy' });

test('right click on a card opens its menu; rename and stop run from it, Escape closes it', async ({ page }) => {
  const sid = await srv.spawn(srv.dirs.a);
  await page.goto(srv.url);
  await card(page, sid).click({ button: 'right' });
  const menu = page.getByTestId('session-menu');
  await expect(menu).toBeVisible();
  // The keyboard is in it: the first item has the focus, Escape gives it back.
  await expect(menu.getByTestId('menu-open')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  await card(page, sid).click({ button: 'right' });
  await menu.getByTestId('menu-rename').click();
  await page.getByTestId('rename-input').fill('from-the-menu');
  await page.getByTestId('confirm-yes').click();
  await expect(card(page, sid)).toContainText('from-the-menu');

  // The context-menu key on a focused card opens it too, arrows walk it.
  await card(page, sid).focus();
  await page.keyboard.press('Shift+F10');
  await expect(menu).toBeVisible();
  await page.keyboard.press('End');
  await expect(menu.getByTestId('menu-kill')).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByTestId('confirm-yes').click();
  await expect(page.getByTestId('session-card')).toHaveCount(0);
});

test('a terminal opened beside a session is a row under it; the card folds them; the pane header lists them', async ({ page }) => {
  const sid = await srv.spawn(srv.dirs.a);
  await openIn(page, sid);
  await card(page, sid).click({ button: 'right' });
  await page.getByTestId('menu-terminals').click();
  await page.getByTestId('session-menu-sub').getByTestId('term-new').click();
  const shell = pane(page, 1).getByTestId('terminal');
  await expect(shell).toBeVisible();
  // Not a session of its own in the rail: a row under its session's card.
  await expect(page.getByTestId('session-card')).toHaveCount(1);
  const rows = page.locator(`[data-testid="term-rows"][data-parent="${sid}"]`);
  await expect(rows.getByTestId('term-row')).toHaveCount(1);
  const toggle = card(page, sid).getByTestId('card-terms-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toContainText('1');
  // The card folds them, and the fold is kept across a reload.
  await toggle.click();
  await expect(rows).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.reload();
  await expect(card(page, sid).getByTestId('card-terms-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(rows).toHaveCount(0);
  await card(page, sid).getByTestId('card-terms-toggle').click();
  await expect(rows.getByTestId('term-row')).toHaveCount(1);
  // A click on the row goes to it: the pane that shows it takes the focus.
  await pane(page, 0).click();
  await rows.getByTestId('term-row').click();
  await expect(pane(page, 1)).toHaveAttribute('data-focus', 'true');
  await expect(rows.getByTestId('term-row')).toHaveAttribute('aria-current', 'true');
  const term = pane(page, 1).getByTestId('terminal');
  await term.click();
  await page.keyboard.type('echo nested-ok');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await term.innerText()).split('\n').map((l) => l.trim())).toContain('nested-ok');
  // The session's pane header lists them in a dropdown.
  await card(page, sid).click();
  const head = page.locator('[data-testid="pane"]').filter({ has: page.locator(`.pane-title`) }).getByTestId('card-terms');
  await head.first().click();
  await expect(page.getByTestId('terms-menu').getByTestId('term-item')).toHaveCount(1);
  await page.keyboard.press('Escape');
});

test('a terminal of its own goes under a session from its menu', async ({ page }) => {
  const sid = await srv.spawn(srv.dirs.a);
  await srv.api('session.rename', { sid, name: 'owner' });
  const { sid: term } = await srv.api('session.shell', { host: 'local', cwd: srv.dirs.a, rows: 24, cols: 80 });
  await page.goto(srv.url);
  await expect(page.getByTestId('session-card')).toHaveCount(2); // on its own
  await card(page, term).click({ button: 'right' });
  await page.getByTestId('menu-parent').click();
  const sub = page.getByTestId('session-menu-sub');
  await expect(sub.getByTestId('parent-item')).toHaveText(/owner/);
  await sub.getByTestId('parent-item').click();
  await expect(page.getByTestId('session-card')).toHaveCount(1);
  await expect(page.locator(`[data-testid="term-rows"][data-parent="${sid}"] [data-testid="term-row"][data-sid="${term}"]`)).toBeVisible();
});

test('the main menu opens the screens through its submenus, by mouse and by keyboard', async ({ page }) => {
  await page.goto(srv.url);
  await page.getByTestId('main-menu-btn').click();
  const mm = page.getByTestId('main-menu');
  await expect(mm).toBeVisible();
  await mm.getByTestId('mm-env').click();
  await expect(page.getByTestId('env')).toBeVisible();
  await page.keyboard.press('Escape');

  // View > Order sessions by > Status, all from the keyboard.
  await page.getByTestId('main-menu-btn').focus();
  await page.keyboard.press('ArrowDown');
  await expect(mm.getByTestId('mm-sessions')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(mm.getByTestId('mm-view')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  const view = page.getByTestId('main-menu-sub').first();
  await expect(view).toBeVisible();
  await view.getByTestId('mm-sort').focus();
  await page.keyboard.press('ArrowRight');
  await page.getByTestId('mm-sort-status').click();
  await expect(page.getByTestId('rail')).toHaveAttribute('data-sort', 'status');
  // A second click on the button closes the menu.
  await page.getByTestId('main-menu-btn').click();
  await expect(mm).toBeVisible();
  await page.getByTestId('main-menu-btn').click();
  await expect(mm).toHaveCount(0);
});

test('Ctrl+V pastes into the terminal, also when the keyboard is elsewhere on the page', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: srv.origin });
  const sid = await srv.spawn(srv.dirs.a);
  await openIn(page, sid);
  const term = pane(page).getByTestId('terminal');
  await term.click();
  await page.evaluate(() => navigator.clipboard.writeText('pasted-in-term'));
  await ctrlV(page);
  await page.keyboard.press('Enter');
  await expect(term).toContainText('line:pasted-in-term');

  // APP mode: the keyboard on the rail; the paste goes to the focused pane's terminal.
  await card(page, sid).focus();
  await expect(page.getByTestId('mode-badge')).toHaveText('APP');
  await page.evaluate(() => navigator.clipboard.writeText('pasted-from-app'));
  await ctrlV(page);
  await page.keyboard.press('Enter');
  await expect(term).toContainText('line:pasted-from-app');
  await srv.waitFor(() => srv.inputLog(srv.dirs.a) === 'pasted-in-term\npasted-from-app\n', 'both pastes in the input log');
});

test('a selection is copied without its padding; Ctrl+C copies it instead of interrupting', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: srv.origin });
  const sid = await srv.spawn(srv.dirs.a);
  await openIn(page, sid);
  const read = () => page.evaluate(() => navigator.clipboard.readText());
  const line = page.locator('.xterm-rows span', { hasText: 'FAKE_CLAUDE_BANNER' }).first();
  const b = await line.boundingBox();
  // Select by triple click: copied on release, trailing blanks gone.
  await page.mouse.click(b.x + 20, b.y + b.height / 2, { clickCount: 3 });
  await expect.poll(read).toMatch(/^FAKE_CLAUDE_BANNER nonce=\d+$/);
  // Ctrl+Shift+C copies the selection again.
  await page.evaluate(() => navigator.clipboard.writeText('x'));
  await ctrlC(page, true);
  await expect.poll(read).toMatch(/^FAKE_CLAUDE_BANNER nonce=\d+$/);
  // Ctrl+C with the selection copies, and the session keeps running.
  await page.evaluate(() => navigator.clipboard.writeText('x'));
  await ctrlC(page);
  await expect.poll(read).toMatch(/^FAKE_CLAUDE_BANNER nonce=\d+$/);
  await page.waitForTimeout(300);
  await expect(card(page, sid)).not.toHaveAttribute('data-state', 'exited');
  await expect(pane(page).locator('.pane-dormant')).toHaveCount(0);
  // A drag that overshoots the pane and ends over the rail still copies (rows past the text
  // add no blank lines).
  await page.evaluate(() => navigator.clipboard.writeText('x'));
  await page.mouse.move(b.x + 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + 140, b.y + b.height / 2, { steps: 4 });
  await page.mouse.move(b.x - 200, b.y + b.height / 2 + 40, { steps: 4 });
  await page.mouse.up();
  await expect.poll(read).toMatch(/^FAKE_CLAUDE_BANNER nonce=\d+$/);
});

test('menus keep the keyboard and the targets straight', async ({ page }) => {
  const a = await srv.spawn(srv.dirs.a);
  const b = await srv.spawn(srv.dirs.b);
  await srv.api('session.rename', { sid: a, name: 'alpha' });
  await srv.api('session.rename', { sid: b, name: 'beta' });
  await openIn(page, a);
  await card(page, b).click({ button: 'right' }); // beta is not in a pane; alpha is
  // B's Environment is about B, not the focused pane's A.
  await page.getByTestId('menu-env').click();
  await expect(page.getByTestId('env-tab-session')).toHaveText('This session: beta');
  await page.keyboard.press('Escape');

  // ArrowDown on the main menu button opens the menu; the rail and the panes stay as they were.
  await page.getByTestId('main-menu-btn').focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('main-menu')).toBeVisible();
  await page.waitForTimeout(400); // past the rail's follow delay
  await expect(card(page, a)).toHaveAttribute('aria-current', 'true');
  await expect(card(page, b)).not.toHaveAttribute('data-selected', 'true');

  // Hover opens a submenu; ArrowRight then moves the keyboard into it.
  await page.getByTestId('mm-view').hover();
  const sub = page.getByRole('menu', { name: 'View' });
  await expect(sub).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(sub.getByTestId('mm-board')).toBeFocused();
  // Back on the parent of the open submenu: it stays open.
  await page.getByTestId('mm-sort').hover();
  await page.getByTestId('mm-view').hover();
  await page.waitForTimeout(500);
  await expect(sub).toBeVisible();
  await page.keyboard.press('Escape');

  // A session's menu closes when its session goes.
  await card(page, b).click({ button: 'right' });
  await expect(page.getByTestId('session-menu')).toBeVisible();
  await srv.api('session.kill', { sid: b });
  await expect(page.getByTestId('session-menu')).toHaveCount(0);
});
