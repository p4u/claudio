import test from 'node:test';
import assert from 'node:assert/strict';
import { placeMenu, MENU_PAD, MENU_GAP } from '../app/placement.js';
import { copyKey, pasteKey, contextKey, isMacPlatform } from '../app/keymap.js';
import { trimSelection } from '../app/clipboard.js';

const VW = 1000, VH = 800, W = 200, H = 300;
const place = (o) => placeMenu({ width: W, height: H, vw: VW, vh: VH, ...o });

test('a context menu opens at the pointer, and flips when it would leave the window', () => {
  assert.deepEqual(place({ x: 100, y: 100 }), { left: 100, top: 100 });
  assert.deepEqual(place({ x: 900, y: 100 }), { left: 700, top: 100 }, 'no room on the right: to the left of the pointer');
  assert.deepEqual(place({ x: 100, y: 700 }), { left: 100, top: 400 }, 'no room below: above the pointer');
  // A window smaller than the menu: pinned to the padding, never off screen.
  assert.deepEqual(placeMenu({ x: 50, y: 50, width: 400, height: 900, vw: 300, vh: 600 }), { left: MENU_PAD, top: MENU_PAD });
});

test('a dropdown opens under its button, above it when there is no room below', () => {
  const anchor = { left: 40, top: 10, right: 120, bottom: 40 };
  assert.deepEqual(place({ anchor }), { left: 40, top: 40 + MENU_GAP });
  const low = { left: 900, top: 700, right: 980, bottom: 730 };
  assert.deepEqual(place({ anchor: low }), { left: VW - MENU_PAD - W, top: 700 - MENU_GAP - H });
});

test('a submenu opens beside its item, on the left when the right is full', () => {
  assert.deepEqual(place({ beside: { left: 100, top: 50, right: 300, bottom: 82 } }), { left: 300 + MENU_GAP, top: 50 });
  assert.deepEqual(place({ beside: { left: 700, top: 50, right: 900, bottom: 82 } }), { left: 700 - MENU_GAP - W, top: 50 });
  assert.deepEqual(place({ beside: { left: 100, top: 700, right: 300, bottom: 732 } }).top, VH - MENU_PAD - H, 'kept inside vertically');
});

const K = (code, o = {}) => ({ type: 'keydown', code, key: o.key ?? '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, repeat: false, ...o });

test('copy keys: Ctrl+C copies only with a selection, Ctrl+Shift+C and Ctrl+Insert always, Cmd+C on a Mac', () => {
  assert.equal(copyKey(K('KeyC', { ctrlKey: true })), false, 'nothing selected: the interrupt');
  assert.equal(copyKey(K('KeyC', { ctrlKey: true }), { selected: true }), true);
  assert.equal(copyKey(K('KeyC', { ctrlKey: true, shiftKey: true })), true);
  assert.equal(copyKey(K('Insert', { ctrlKey: true })), true);
  assert.equal(copyKey(K('KeyC', { metaKey: true }), { mac: true }), true);
  assert.equal(copyKey(K('KeyC', { metaKey: true })), false, 'Meta+C is not copy off a Mac');
  assert.equal(copyKey(K('KeyC', { ctrlKey: true, altKey: true }), { selected: true }), false, 'AltGr / Ctrl+Alt is never copy');
  assert.equal(copyKey(K('KeyC', { ctrlKey: true, type: 'keyup' }), { selected: true }), false, 'only the keydown');
  assert.equal(copyKey(K('KeyC', { ctrlKey: true, repeat: true }), { selected: true }), false);
});

test('paste keys: Ctrl+V, Ctrl+Shift+V, Shift+Insert, Cmd+V on a Mac', () => {
  for (const ev of [K('KeyV', { ctrlKey: true }), K('KeyV', { ctrlKey: true, shiftKey: true }), K('Insert', { shiftKey: true })]) assert.equal(pasteKey(ev), true, JSON.stringify(ev));
  assert.equal(pasteKey(K('KeyV', { metaKey: true }), { mac: true }), true);
  assert.equal(pasteKey(K('KeyV', { metaKey: true })), false);
  assert.equal(pasteKey(K('KeyV')), false, 'a plain v types');
  assert.equal(pasteKey(K('KeyV', { ctrlKey: true, altKey: true })), false);
  assert.equal(pasteKey(K('Insert', { ctrlKey: true })), false, 'Ctrl+Insert copies');
});

test('the context-menu key and Shift+F10 open a menu', () => {
  assert.equal(contextKey(K('ContextMenu', { key: 'ContextMenu' })), true);
  assert.equal(contextKey(K('F10', { key: 'F10', shiftKey: true })), true);
  assert.equal(contextKey(K('F10', { key: 'F10' })), false);
  assert.equal(contextKey(K('ContextMenu', { key: 'ContextMenu', ctrlKey: true })), false);
  assert.equal(isMacPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), true);
  assert.equal(isMacPlatform('Mozilla/5.0 (X11; Linux x86_64)'), false);
});

test('a copied selection loses the blanks xterm pads lines with, not its indentation', () => {
  assert.equal(trimSelection('FAKE nonce=1      '), 'FAKE nonce=1');
  assert.equal(trimSelection('  fn a() {   \n    b();\t\n  }   '), '  fn a() {\n    b();\n  }');
  assert.equal(trimSelection('a\n\nb  '), 'a\n\nb');
  assert.equal(trimSelection('FAKE nonce=1   \n   \n\n'), 'FAKE nonce=1', 'empty rows a drag went past');
  assert.equal(trimSelection('a  \r\n   \r\n'), 'a', 'xterm on Windows joins with CRLF');
  assert.equal(trimSelection('a  \r\n  b \r\n'), 'a\n  b');
  assert.equal(trimSelection(''), '');
});
