// Scrolling a terminal: wheel steps, wheel reports for apps that read the mouse, the rail's
// geometry. Pure.

export const SCROLLBAR_MODES = ['auto', 'always', 'off'];
export const SPEED_MIN = 1, SPEED_MAX = 10, SPEED_DEFAULT = 3;

// What scrolls in this terminal:
// - buffer: xterm's own scrollback (a shell, claude's classic renderer);
// - app: an alt-screen app that reads the mouse (claude's fullscreen renderer, vim with mouse=a),
//   scrolled with wheel reports, as a terminal does;
// - keys: an alt-screen app without the mouse (less), scrolled with page keys;
// - none: a primary screen with nothing above it yet.
export function scrollMode({ alt, mouse, baseY }) {
  if (alt) return mouse ? 'app' : 'keys';
  return baseY > 0 ? 'buffer' : 'none';
}

// Lines one wheel event moves at `speed` lines per notch, with the fraction carried to the next
// event (a trackpad sends many small ones). A notch is 100 px, or 3 lines in line mode (Firefox).
// Positive is down. { lines, carry }.
export function wheelLines({ deltaY, deltaMode }, speed, carry = 0, rows = 24) {
  const step = deltaMode === 2 ? deltaY * rows : (deltaMode === 1 ? deltaY / 3 : deltaY / 100) * speed;
  const total = step + carry;
  const lines = Math.trunc(total);
  return { lines, carry: total - lines };
}

// `n` wheel reports at cell (col, row), 0-based: SGR (1006) when the app asked for it, else the
// X10 form (one byte a coordinate, so capped at 223).
export function wheelReports(up, n, col, row, sgr) {
  const b = up ? 64 : 65;
  const one = sgr
    ? `\x1b[<${b};${col + 1};${row + 1}M`
    : `\x1b[M${String.fromCharCode(32 + b, 32 + Math.min(col + 1, 223), 32 + Math.min(row + 1, 223))}`;
  return one.repeat(Math.max(0, n));
}

export const KEYS = {
  pageUp: '\x1b[5~', pageDown: '\x1b[6~',
  top: '\x1b[1;5H', bottom: '\x1b[1;5F', // Ctrl+Home, Ctrl+End
};

// The thumb of a buffer's scrollbar in a track of `track` px: { top, height } in px.
export function thumb({ viewportY, baseY, rows }, track, min = 24) {
  const total = baseY + rows;
  const height = Math.min(track, Math.max(min, (track * rows) / total));
  const top = baseY > 0 ? ((track - height) * viewportY) / baseY : 0;
  return { top, height };
}

// The first buffer line shown when the thumb's top is at `top` px.
export function lineAt(top, track, height, baseY) {
  const room = track - height;
  if (room <= 0) return 0;
  return Math.round((Math.min(room, Math.max(0, top)) / room) * baseY);
}
