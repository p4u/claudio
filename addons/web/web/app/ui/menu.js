// Menus: a context menu at the pointer, a dropdown under a button, each with submenus.
// One is open at a time (`menu`): its items and, per level, the submenu that is open. While it
// is, the keyboard is in it (arrows, Enter, Escape) and the rest of the page leaves the keys alone.
import { html } from 'htm/preact';
import { signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { placeMenu } from '../placement.js';
import { model } from '../store.js';

// An item: { label, icon?, keys?, hint?, run?, submenu?: [item], disabled?, danger?, checked? };
// { sep: true } is a separator. A submenu with no items is left out.
function norm(items) {
  return items.filter(Boolean).map((it) => {
    const sub = it.submenu ? norm(typeof it.submenu === 'function' ? it.submenu() : it.submenu) : null;
    return sub ? { ...it, submenu: sub } : { ...it, submenu: null };
  }).filter((it) => it.sep || it.submenu?.length || (!it.submenu && it.label));
}

export const menu = signal(null); // { id, at, items, path, beside, label, testid, origin }
export const menuOpen = () => menu.value !== null;

// openMenu(at, items, { id, label, testid, el }): `at` is { x, y } (a context menu) or { anchor } (a
// dropdown under that element); `el` is what it was opened on, so a scroll that moves that closes
// it. The keyboard goes to the first item; Escape brings it back to the element that had it.
// `sid`: the session it is about; the menu closes when that session goes.
export function openMenu(at, items, { id = 'menu', label = 'Menu', testid = 'menu', el = null, sid = null } = {}) {
  const list = norm(items);
  if (!list.length) return;
  menu.value = { id, sid, at, items: list, path: [], beside: [], label, testid, el, focusLevel: null, focusReq: 0, origin: document.activeElement instanceof HTMLElement ? document.activeElement : null };
}

export function closeMenu(refocus = false) {
  const m = menu.value;
  menu.value = null;
  if (refocus && m?.origin?.isConnected) m.origin.focus({ preventScroll: true });
}

let host = null; // the root of the open menu
let hoverTimer = null; // closing a submenu the pointer just left
const LINGER = 250; // ms to cross the items below on the way to a submenu

const boxItems = (m, level) => {
  let list = m.items;
  for (let l = 0; l < level; l++) list = list[m.path[l]].submenu;
  return list;
};
const itemEl = (level, i) => host?.querySelector(`[data-mi="${level}:${i}"]`);
function focusItem(level, i) {
  const el = itemEl(level, i);
  if (!el) return;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'nearest' }); // a menu taller than the window scrolls
}
const usable = (list) => list.map((it, i) => (it.sep || it.disabled ? null : i)).filter((i) => i !== null);

// The submenu of item `i` at `level` opens beside its button (`rect`); those deeper are replaced.
function openSub(level, i, rect, focus) {
  const m = menu.value;
  const same = m.path[level] === i && m.path.length === level + 1;
  menu.value = { ...m, path: [...m.path.slice(0, level), i], beside: same ? m.beside : [...m.beside.slice(0, level), rect], focusLevel: focus ? level + 1 : null, focusReq: m.focusReq + (focus ? 1 : 0) };
}
function closeSub(level) {
  const m = menu.value;
  if (m.path.length > level) menu.value = { ...m, path: m.path.slice(0, level), beside: m.beside.slice(0, level) };
}
const run = (it) => { closeMenu(false); it.run?.(); };

function MenuBox({ m, level }) {
  const ref = useRef(null);
  const [at, setAt] = useState(null); // until measured: drawn out of sight
  const items = boxItems(m, level);
  useLayoutEffect(() => {
    const r = ref.current.getBoundingClientRect();
    setAt(placeMenu({ ...(level === 0 ? m.at : { beside: m.beside[level - 1] }), width: r.width, height: r.height, vw: innerWidth, vh: innerHeight }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Once placed (a hidden box cannot take the focus), before any next key: the first item of the
  // menu, or of a submenu opened from the keyboard.
  useLayoutEffect(() => {
    if (!at) return;
    if (level === 0 ? !ref.current.contains(document.activeElement) : menu.value?.focusLevel === level) focusItem(level, usable(items)[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at, m.focusReq]);

  const onKey = (e) => {
    const cur = menu.value;
    if (!cur) return;
    const list = boxItems(cur, level);
    const ok = usable(list);
    if (!ok.length) return;
    const here = ok.findIndex((i) => itemEl(level, i) === document.activeElement);
    const at = here < 0 ? -1 : ok[here];
    const step = (d) => focusItem(level, here < 0 ? (d > 0 ? ok[0] : ok[ok.length - 1]) : ok[(here + d + ok.length) % ok.length]);
    const enterSub = (i, el) => openSub(level, i, el.getBoundingClientRect(), true);
    let handled = true;
    switch (e.key) {
      case 'ArrowDown': step(1); break;
      case 'ArrowUp': step(-1); break;
      case 'Home': focusItem(level, ok[0]); break;
      case 'End': focusItem(level, ok[ok.length - 1]); break;
      case 'ArrowRight': if (at >= 0 && list[at].submenu) enterSub(at, itemEl(level, at)); break;
      case 'ArrowLeft': if (level > 0) { const back = menu.value.path[level - 1]; closeSub(level - 1); focusItem(level - 1, back); } break;
      case 'Enter': case ' ':
        if (at < 0) break;
        if (list[at].submenu) enterSub(at, itemEl(level, at)); else run(list[at]);
        break;
      case 'Escape': closeMenu(true); break;
      case 'Tab': closeMenu(false); e.stopPropagation(); return; // the browser moves the focus on
      default: handled = false;
    }
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  };

  return html`<div class="menu popover" role="menu" aria-label=${level === 0 ? m.label : boxItems(m, level - 1)[m.path[level - 1]].label} data-level=${level}
    data-testid=${level === 0 ? m.testid : `${m.testid}-sub`} ref=${ref} style=${at ? `left:${at.left}px;top:${at.top}px` : 'left:0;top:0;visibility:hidden'} onKeyDown=${onKey}
    onContextMenu=${(e) => e.preventDefault()}>
    <ul class="menu-list">
      ${items.map((it, i) => it.sep ? html`<li class="menu-sep" role="separator" key=${i}></li>` : html`<li class="menu-li" key=${i}>
        <button type="button" role=${it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} class=${it.danger ? 'menu-item danger' : 'menu-item'}
          data-mi=${`${level}:${i}`} data-testid=${it.testid} aria-disabled=${it.disabled ? 'true' : null} aria-checked=${it.checked === undefined ? null : String(!!it.checked)}
          aria-haspopup=${it.submenu ? 'menu' : null} aria-expanded=${it.submenu ? m.path[level] === i : null}
          onPointerDown=${it.disabled ? (e) => e.preventDefault() : null}
          onPointerMove=${(e) => {
            // A move, not an enter: an item that appears under a still mouse (a menu opened
            // from the keyboard) gets an enter too, and must not take the focus or close a submenu.
            if (e.pointerType !== 'mouse' || it.disabled) return;
            clearTimeout(hoverTimer);
            if (document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true });
            if (it.submenu) { if (m.path[level] !== i) openSub(level, i, e.currentTarget.getBoundingClientRect(), false); }
            else if (m.path.length > level) hoverTimer = setTimeout(() => closeSub(level), LINGER);
          }}
          onClick=${(e) => {
            if (it.disabled) return;
            if (it.submenu) openSub(level, i, e.currentTarget.getBoundingClientRect(), e.detail === 0);
            else run(it);
          }}>
          <span class="menu-ico" aria-hidden="true">${it.checked ? '✓' : it.icon ?? ''}</span><span class="menu-label">${it.label}</span>
          ${it.hint ? html`<span class="menu-hint">${it.hint}</span>` : null}${it.keys ? html`<kbd>${it.keys}</kbd>` : null}${it.submenu ? html`<span class="menu-sub" aria-hidden="true">▸</span>` : null}
        </button>
        ${it.submenu && m.path[level] === i ? html`<div class="menu-nested" onPointerEnter=${() => clearTimeout(hoverTimer)}><${MenuBox} m=${m} level=${level + 1} /><//>` : null}
      </li>`)}
    </ul>
  </div>`;
}

export function MenuHost() {
  const ref = useRef(null);
  const m = menu.value;
  if (m?.sid && !model.value.sessions[m.sid]) queueMicrotask(() => { if (menu.value === m) closeMenu(false); });
  useEffect(() => { host = ref.current; }, []);
  useEffect(() => {
    if (!m) return undefined;
    clearTimeout(hoverTimer);
    const root = () => ref.current;
    // A press outside closes it; one on the button that opened it is that button's to handle
    // (a second click closes it).
    const opener = () => { const el = menu.value?.el; return el?.matches?.('[aria-haspopup]') ? el : null; };
    const outside = (e) => { if (!root()?.contains(e.target) && !opener()?.contains(e.target)) closeMenu(false); };
    // A scroll that moves what the menu was opened on closes it (a terminal of another pane
    // printing does not).
    const scrolled = (e) => {
      const el = menu.value?.el;
      if (root()?.contains(e.target) || !el) return;
      if (e.target === el || e.target.contains?.(el)) closeMenu(false);
    };
    const onContext = (e) => { if (root()?.contains(e.target)) e.preventDefault(); };
    const shut = () => closeMenu(false);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', scrolled, true);
    document.addEventListener('contextmenu', onContext);
    window.addEventListener('resize', shut);
    window.addEventListener('blur', shut);
    return () => {
      clearTimeout(hoverTimer);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', scrolled, true);
      document.removeEventListener('contextmenu', onContext);
      window.removeEventListener('resize', shut);
      window.removeEventListener('blur', shut);
    };
  }, [!!m]);
  // An open menu is `aria-expanded`, which keeps the focus from following the mouse (app.js).
  return html`<div class="menu-host" ref=${ref} data-testid="menu-host" ...${m ? { 'aria-haspopup': 'menu', 'aria-expanded': 'true' } : { 'aria-expanded': 'false' }}>${m ? html`<${MenuBox} m=${m} level=${0} />` : null}</div>`;
}
