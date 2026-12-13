import test from 'node:test';
import assert from 'node:assert/strict';
import { scrollMode, wheelLines, wheelReports, thumb, lineAt } from '../app/scroll.js';

test('what scrolls: the scrollback, an app that reads the mouse, page keys, or nothing', () => {
  assert.equal(scrollMode({ alt: false, mouse: false, baseY: 10 }), 'buffer');
  assert.equal(scrollMode({ alt: false, mouse: false, baseY: 0 }), 'none');
  assert.equal(scrollMode({ alt: true, mouse: true, baseY: 0 }), 'app'); // claude's fullscreen renderer
  assert.equal(scrollMode({ alt: true, mouse: false, baseY: 0 }), 'keys');
  assert.equal(scrollMode({ alt: false, mouse: true, baseY: 50 }), 'app'); // the mouse wins over scrollback
});

test('a wheel notch moves `speed` lines, and a trackpad\'s small steps add up', () => {
  assert.deepEqual(wheelLines({ deltaY: -100, deltaMode: 0 }, 3), { lines: -3, carry: 0 });
  assert.equal(wheelLines({ deltaY: 3, deltaMode: 1 }, 5).lines, 5); // Firefox: 3 lines a notch
  assert.equal(wheelLines({ deltaY: 1, deltaMode: 2 }, 3, 0, 30).lines, 30); // a page
  let carry = 0, total = 0;
  for (let i = 0; i < 20; i++) {
    const r = wheelLines({ deltaY: 7, deltaMode: 0 }, 3, carry);
    total += r.lines;
    carry = r.carry;
  }
  assert.equal(total, 4, '140 px at 3 lines a notch');
});

test('wheel reports: SGR when asked for, else X10 with its coordinates capped', () => {
  assert.equal(wheelReports(true, 2, 4, 9, true), '\x1b[<64;5;10M\x1b[<64;5;10M');
  assert.equal(wheelReports(false, 1, 0, 0, true), '\x1b[<65;1;1M');
  assert.equal(wheelReports(true, 1, 0, 0, false), '\x1b[M`!!');
  assert.equal(wheelReports(false, 1, 400, 0, false), `\x1b[Ma${String.fromCharCode(255)}!`);
  assert.equal(wheelReports(true, 0, 0, 0, true), '');
});

test('the thumb: sized by the share shown, placed by the first line shown, and back', () => {
  assert.deepEqual(thumb({ viewportY: 0, baseY: 300, rows: 100 }, 400), { top: 0, height: 100 });
  assert.deepEqual(thumb({ viewportY: 300, baseY: 300, rows: 100 }, 400), { top: 300, height: 100 });
  assert.equal(thumb({ viewportY: 0, baseY: 100000, rows: 30 }, 400).height, 24, 'never thinner than the minimum');
  assert.equal(lineAt(150, 400, 100, 300), 150);
  assert.equal(lineAt(-20, 400, 100, 300), 0);
  assert.equal(lineAt(999, 400, 100, 300), 300);
});
