// xterm.js owned by a pane through a ref: Preact never re-renders what lives in `el`.
// One handle per mounted pane. OSC 52 clipboard writes are ignored (no clipboard addon) and
// every link asks before it opens (docs/web-protocol.md §7).
// The clipboard: a selection is copied when the mouse is released (anywhere, even outside the
// pane), and by Ctrl+Shift+C, Ctrl+Insert, Cmd+C, or Ctrl+C while something is selected (with
// nothing selected Ctrl+C stays the interrupt). Ctrl+V pastes (xterm alone would send ^V): the
// key is left to the browser, whose paste xterm turns into a bracketed paste.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import { tuiBinding, shiftEnterBytes, copyKey, pasteKey, isMacPlatform } from './keymap.js';
import { copyText, trimSelection } from './clipboard.js';
import { toast } from './ui/toasts.js';
import { conn, req, sendInput, onOutput, onServerEvent } from './store.js';
import { shouldSendResize, resizePolicy } from './panes.js';
import { confirm } from './ui/modal.js';
import { createLatexLayer } from './ui/latex-layer.js';
import { signal } from '@preact/signals';
import { settings } from './settings.js';
import { scrollMode, wheelLines, wheelReports, KEYS } from './scroll.js';

const handles = new Map(); // sid -> handle
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);
const MAC = isMacPlatform(globalThis.navigator?.userAgent ?? '');

// The selection of `term` to the clipboard; a refusal is said once per page.
let refusedOnce = false;
async function copySelection(term) {
  const text = trimSelection(term.getSelection());
  if (!text) return false;
  const ok = await copyText(text);
  if (!ok && !refusedOnce) {
    refusedOnce = true;
    toast({ text: 'The browser refused to copy. Use the browser menu (right click) or Ctrl+Shift+C.', level: 'warn' });
  }
  return ok;
}

export function focusTerminal(sid) {
  const h = handles.get(sid);
  h?.focus();
  return !!h;
}

export function refitTerminal(sid) {
  handles.get(sid)?.refit();
}

export function termSize(sid) {
  const h = handles.get(sid);
  return h ? { rows: h.term.rows, cols: h.term.cols } : null;
}

// The ANSI set and the terminal colours live in tokens.css (--ansi-*, --term-*): plain colours,
// derived from DESIGN.md's palette.
const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];

function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function look() {
  const size = parseInt(cssVar('--term-font-size', '14'), 10) || 14;
  const theme = {};
  for (const c of ANSI) {
    theme[c] = cssVar(`--ansi-${c}`);
    theme[`bright${c[0].toUpperCase()}${c.slice(1)}`] = cssVar(`--ansi-bright-${c}`);
  }
  return {
    fontSize: size,
    fontFamily: cssVar('--font-mono', 'monospace'),
    fontWeight: 400,
    fontWeightBold: 700, // claude's bold output: JetBrains Mono Bold, the only bold in the app
    theme: {
      ...theme,
      background: cssVar('--term-bg'),
      foreground: cssVar('--term-fg'),
      cursor: cssVar('--term-cursor'),
      cursorAccent: cssVar('--term-bg'),
      selectionBackground: cssVar('--term-selection'),
      // The scrollbar is always shown (layout.css): a thumb in the hairline tokens.
      scrollbarSliderBackground: cssVar('--border-strong'),
      scrollbarSliderHoverBackground: cssVar('--text-muted'),
      scrollbarSliderActiveBackground: cssVar('--text-muted'),
    },
  };
}

export async function openLink(uri) {
  let url;
  try { url = new URL(uri); } catch { return; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
  const ok = await confirm({ title: 'Open link?', body: url.href, yes: 'Open', no: 'Cancel' });
  if (ok) window.open(url.href, '_blank', 'noopener');
}

// opts: {sid, el, isFocused(): bool, onAttached({rows, cols})}
export function createTerm({ sid, el, isFocused, onAttached, onFit }) {
  let disposed = false;
  let opened = false;
  let lastSent = null; // the size the PTY is believed to have
  let mine = null; // the size THIS tab last asked for (attach or resize)
  let wantFocus = false; // focus() came before the terminal was opened
  let timer = null;
  let raf = 0;
  const fit = new FitAddon();
  const search = new SearchAddon();
  const term = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    scrollback: 5000,
    linkHandler: { activate: (_ev, text) => { openLink(text); }, allowNonHttpProtocols: false },
    ...look(),
  });
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = '11';
  term.loadAddon(new WebLinksAddon((_ev, uri) => { openLink(uri); }));
  term.loadAddon(search);
  const latex = createLatexLayer(term, sid);

  const size = () => ({ rows: term.rows, cols: term.cols });
  const hasBox = () => el.clientWidth > 8 && el.clientHeight > 8;

  // The xterm grid always equals the PTY size this pane last learned; only the focused pane
  // changes the PTY (and then the grid follows what was sent).
  function proposed() {
    if (!hasBox()) return null;
    try {
      const d = fit.proposeDimensions();
      return d && d.rows > 0 && d.cols > 0 ? { rows: d.rows, cols: d.cols } : null;
    } catch { return null; }
  }

  function sendResize() {
    timer = null;
    if (disposed || conn.value !== 'open') return;
    const s = proposed();
    if (!s || !shouldSendResize({ focused: isFocused(), cause: 'fit', size: s, lastSent })) return;
    lastSent = s;
    mine = s;
    term.resize(s.cols, s.rows);
    measure();
    onAttached?.({ ...s, foreign: false });
    req('session.resize', { sid, ...s }).catch(() => {});
  }

  function refit() {
    if (disposed || !opened) return;
    measure();
    const s = proposed();
    if (!s) return;
    onFit?.(s);
    if (!shouldSendResize({ focused: isFocused(), cause: 'fit', size: s, lastSent })) return;
    clearTimeout(timer);
    timer = setTimeout(sendResize, resizePolicy().debounceMs);
  }

  // The pane in use takes the PTY's size back from another client (tmux's "latest"): a key or a
  // paste in it, a click in it, its window coming back. Never on onData, which also carries the
  // terminal's own replies (focus reports, device attributes): two panes would trade the size.
  // Nothing when the PTY already has this pane's fit.
  function claim() {
    if (disposed || !opened || !isFocused()) return;
    const s = proposed();
    if (!s || (lastSent && lastSent.rows === s.rows && lastSent.cols === s.cols)) return;
    clearTimeout(timer);
    sendResize();
  }

  // A grid taller than its box (another client's size) is shifted up just enough to show the
  // cursor row, where claude's prompt is; never past the grid's top, so a prompt near the top of
  // a fresh terminal stays in view too. Measured on every resize, applied on every cursor move.
  let over = 0; // rows of the grid below the box
  let cellH = 0;
  let shiftPx = 0;
  function measure() {
    if (disposed || !opened) return;
    const screen = term.element?.querySelector('.xterm-screen');
    const cs = getComputedStyle(el);
    const room = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    cellH = screen && term.rows ? screen.offsetHeight / term.rows : 0;
    over = cellH > 0 ? Math.max(0, term.rows - Math.floor(room / cellH)) : 0;
    follow();
  }
  function follow() {
    const rows = over > 0 ? Math.min(over, Math.max(0, term.buffer.active.cursorY + 1 - (term.rows - over))) : 0;
    const px = rows * cellH;
    if (px === shiftPx) return;
    shiftPx = px;
    if (term.element) term.element.style.marginTop = px ? `${-px}px` : '';
  }

  // Scrolling (app/scroll.js), drawn by the pane's rail. xterm's wheel moves the scrollback, or
  // sends an app that reads the mouse one report an event whatever its size (claude's fullscreen
  // renderer scrolls a line a report): this moves both `scrollSpeed` lines a notch.
  const scroll = signal({ mode: 'none', viewportY: 0, baseY: 0, rows: term.rows, below: 0 });
  let sgr = false; // the app asked for SGR mouse reports (1006); a snapshot re-sends it
  let appUp = 0; // lines an app was scrolled up from here; a guess: the app may stop at its top
  let carry = 0;
  const decset = (on) => (params) => { if (params.includes(1006)) sgr = on; return false; };
  const d6 = term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, decset(true));
  const d7 = term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, decset(false));
  const d10 = term.parser.registerEscHandler({ final: 'c' }, () => { sgr = false; return false; }); // RIS
  function syncScroll() {
    const b = term.buffer.active;
    const mode = scrollMode({ alt: b.type === 'alternate', mouse: term.modes.mouseTrackingMode !== 'none', baseY: b.baseY });
    if (mode !== 'app') appUp = 0;
    const below = mode === 'buffer' ? b.baseY - b.viewportY : appUp;
    const v = scroll.value;
    if (v.mode === mode && v.viewportY === b.viewportY && v.baseY === b.baseY && v.rows === term.rows && v.below === below) return;
    scroll.value = { mode, viewportY: b.viewportY, baseY: b.baseY, rows: term.rows, below };
  }
  // The cell under a pointer event; else a row near the top, where claude's transcript is.
  function cellAt(ev) {
    const r = ev && term.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
    if (!r?.width || !r.height) return { col: term.cols >> 1, row: term.rows >> 2 };
    const clamp = (v, n) => Math.min(n - 1, Math.max(0, Math.floor(v)));
    return { col: clamp(((ev.clientX - r.left) / r.width) * term.cols, term.cols), row: clamp(((ev.clientY - r.top) / r.height) * term.rows, term.rows) };
  }
  // Moves `n` lines, down when positive, whatever scrolls here.
  function scrollBy(n, ev) {
    if (!n) return;
    const mode = scroll.value.mode;
    if (mode === 'buffer' || mode === 'none') { term.scrollLines(n); return; }
    const k = Math.min(Math.abs(n), 500);
    if (mode === 'app') {
      const { col, row } = cellAt(ev);
      const r = wheelReports(n < 0, k, col, row, sgr);
      sendInput(sid, sgr ? r : Uint8Array.from(r, (c) => c.charCodeAt(0))); // X10: one byte a char
      appUp = Math.max(0, appUp - n);
      syncScroll();
    } else {
      sendInput(sid, (term.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') .concat(n < 0 ? 'A' : 'B').repeat(k));
    }
  }
  // An app pages with its keys: claude's wheel accelerates, so a burst of reports moves it an
  // unpredictable distance.
  function scrollPage(dir) {
    const mode = scroll.value.mode;
    if (mode === 'buffer' || mode === 'none') { term.scrollPages(dir); return; }
    sendInput(sid, dir < 0 ? KEYS.pageUp : KEYS.pageDown);
    if (mode === 'app') { appUp = Math.max(0, appUp - dir * (term.rows >> 1)); syncScroll(); }
  }
  function scrollEdge(dir) {
    const mode = scroll.value.mode;
    if (mode === 'buffer' || mode === 'none') { if (dir < 0) term.scrollToTop(); else term.scrollToBottom(); return; }
    sendInput(sid, dir < 0 ? KEYS.top : KEYS.bottom);
    if (mode === 'app') { appUp = dir < 0 ? Math.max(appUp, 1) : 0; syncScroll(); }
  }
  // In the capture phase: xterm's scrollback viewport takes the wheel before any handler of its own.
  function onWheel(ev) {
    if (ev.shiftKey || ev.ctrlKey || ev.metaKey) return; // xterm's own (shift), the browser's zoom
    syncScroll();
    if (scroll.value.mode === 'none') return;
    ev.preventDefault();
    ev.stopPropagation();
    const r = wheelLines(ev, settings.value.scrollSpeed, carry, term.rows);
    carry = r.carry;
    scrollBy(r.lines, ev);
  }
  el.addEventListener('wheel', onWheel, { capture: true, passive: false });

  // A move to a screen of another density keeps the box's CSS size (no ResizeObserver call) but
  // can change the cell size: refit, and watch the new density.
  let dpr = null;
  const onDpr = () => { watchDpr(); refit(); requestAnimationFrame(measure); };
  function watchDpr() {
    dpr?.removeEventListener('change', onDpr);
    dpr = globalThis.matchMedia?.(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`) ?? null;
    dpr?.addEventListener?.('change', onDpr);
  }

  function attach() {
    if (disposed || !opened || conn.value !== 'open') return;
    const s = proposed() ?? size();
    term.resize(s.cols, s.rows);
    lastSent = s;
    mine = s;
    onAttached?.({ ...s, foreign: false });
    onFit?.(s);
    req('session.attach', { sid, ...s }).catch(() => {});
  }

  const offOut = onOutput(sid, (bytes) => { if (!disposed) term.write(bytes); });
  const offEv = onServerEvent((ev) => {
    if (ev.ev !== 'attached' || ev.sid !== sid || disposed) return;
    term.resize(ev.cols, ev.rows);
    term.reset(); // the next output frame is the snapshot
    sgr = false;
    measure();
    lastSent = { rows: ev.rows, cols: ev.cols };
    // Foreign only when the size is not the one this tab asked for: another client sized the PTY.
    // A pane here that merely differs from the focused pane's fit just letterboxes.
    const foreign = !!mine && (mine.rows !== ev.rows || mine.cols !== ev.cols);
    onAttached?.({ rows: ev.rows, cols: ev.cols, foreign });
  });

  // Keys the app takes first (document capture already did, this is the belt) and Shift+Enter:
  // claude's newline is ESC CR, which xterm does not send for Shift.
  term.attachCustomKeyEventHandler((ev) => {
    if (tuiBinding(ev)) return false;
    // Copy: the app's, never the session's (Ctrl+C with a selection is not an interrupt).
    if (copyKey(ev, { mac: MAC, selected: term.hasSelection() })) {
      ev.preventDefault();
      copySelection(term).then((ok) => { if (ok && !disposed && ev.ctrlKey && !ev.shiftKey) term.clearSelection(); });
      return false;
    }
    // Paste: left to the browser (no preventDefault), whose paste event xterm takes.
    if (pasteKey(ev, { mac: MAC })) { claim(); return false; }
    // Shift+PageUp/PageDown scroll, as in most terminals.
    if (ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey && (ev.key === 'PageUp' || ev.key === 'PageDown')) {
      ev.preventDefault();
      if (ev.type === 'keydown') scrollPage(ev.key === 'PageUp' ? -1 : 1);
      return false;
    }
    // A key brings an app back to its bottom (claude's input does).
    if (ev.type === 'keydown' && appUp && !MODIFIERS.has(ev.key)) { appUp = 0; syncScroll(); }
    if (ev.type === 'keydown' && !MODIFIERS.has(ev.key)) claim();
    const nl = shiftEnterBytes(ev);
    if (!nl) return true;
    ev.preventDefault();
    if (ev.type === 'keydown') sendInput(sid, nl);
    return false;
  });

  const d3 = term.onCursorMove(follow);
  const d4 = term.onWriteParsed(syncScroll);
  const d5 = term.buffer.onBufferChange(syncScroll);
  const d8 = term.onScroll(syncScroll);
  const d9 = term.onResize(syncScroll);
  const d1 = term.onData((d) => sendInput(sid, d));
  const d2 = term.onBinary((d) => sendInput(sid, Uint8Array.from(d, (c) => c.charCodeAt(0) & 0xff)));

  // Copy on select: a selection made with the mouse is copied when the button is released, also
  // when that happens outside the pane (a drag that overshoots).
  let selecting = false;
  const startSelect = (e) => { selecting = e.button === 0; };
  const copy = () => {
    if (!selecting) return;
    selecting = false;
    // xterm ends a drag's selection on the mouseup that follows this pointerup.
    setTimeout(() => { if (!disposed && term.hasSelection()) copySelection(term); }, 0);
  };
  el.addEventListener('pointerdown', startSelect, true); // capture: xterm stops the bubbling one
  document.addEventListener('pointerup', copy, true);
  el.addEventListener('pointerdown', claim);
  el.addEventListener('paste', claim, true);
  globalThis.addEventListener?.('focus', claim);

  const ro = new ResizeObserver(() => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; refit(); });
  });

  const mo = new MutationObserver(() => {
    const l = look();
    term.options.theme = l.theme;
    if (term.options.fontSize !== l.fontSize) term.options.fontSize = l.fontSize;
    refit();
    requestAnimationFrame(measure); // the new cell size is laid out by then
    latex.schedule();
  });

  const fontReady = document.fonts?.load ? document.fonts.load(`${look().fontSize}px "JetBrains Mono"`).catch(() => {}) : Promise.resolve();
  fontReady.then(() => {
    if (disposed) return;
    term.open(el);
    opened = true;
    latex.attach();
    if (wantFocus) { wantFocus = false; term.focus(); }
    ro.observe(el);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    watchDpr();
    attach();
  });

  const handle = {
    sid, term, attach, refit, scroll, scrollBy, scrollPage, scrollEdge,
    scrollToLine(y) { term.scrollToLine(y); },
    focus() { if (opened) term.focus(); else wantFocus = true; },
    findNext(q) { return search.findNext(q); },
    findPrevious(q) { return search.findPrevious(q); },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect(); mo.disconnect(); latex.dispose();
      el.removeEventListener('pointerdown', startSelect, true);
      document.removeEventListener('pointerup', copy, true);
      el.removeEventListener('pointerdown', claim);
      el.removeEventListener('paste', claim, true);
      el.removeEventListener('wheel', onWheel, true);
      globalThis.removeEventListener?.('focus', claim);
      dpr?.removeEventListener('change', onDpr);
      offOut(); offEv(); d1.dispose(); d2.dispose(); d3.dispose(); d4.dispose(); d5.dispose(); d6.dispose(); d7.dispose(); d8.dispose(); d9.dispose(); d10.dispose();
      if (handles.get(sid) === handle) handles.delete(sid);
      if (conn.value === 'open') req('session.detach', { sid }).catch(() => {});
      term.dispose();
    },
  };
  handles.set(sid, handle);
  return handle;
}
