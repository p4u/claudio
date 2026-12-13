// User settings in localStorage['claudio.settings'].
import { signal } from '@preact/signals';
import { clampDrawer, DRAWER_DEFAULT } from './layout.js';
import { SCROLLBAR_MODES, SPEED_MIN, SPEED_MAX, SPEED_DEFAULT } from './scroll.js';

export const TEXT_SIZES = ['small', 'normal', 'large'];
const RAIL_SORTS = ['host', 'recent', 'status', 'project']; // railview.js SORT_MODES
export const DEFAULTS = { fontSize: 15, textSize: 'normal', sound: false, notifications: false, drawerWidth: DRAWER_DEFAULT, railCollapsed: false, renderFormulas: true, inlineComposer: false, railSort: 'host', scrollbar: 'auto', scrollSpeed: SPEED_DEFAULT };
const KEY = 'claudio.settings';

export function sanitize(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const size = Number(o.fontSize);
  const speed = Number(o.scrollSpeed);
  return {
    textSize: TEXT_SIZES.includes(o.textSize) ? o.textSize : DEFAULTS.textSize,
    fontSize: Number.isFinite(size) ? Math.min(24, Math.max(10, Math.round(size))) : DEFAULTS.fontSize,
    sound: o.sound === true,
    drawerWidth: clampDrawer(o.drawerWidth ?? DRAWER_DEFAULT),
    railCollapsed: o.railCollapsed === true,
    renderFormulas: o.renderFormulas !== false,
    inlineComposer: o.inlineComposer === true,
    railSort: RAIL_SORTS.includes(o.railSort) ? o.railSort : DEFAULTS.railSort,
    scrollbar: SCROLLBAR_MODES.includes(o.scrollbar) ? o.scrollbar : DEFAULTS.scrollbar,
    scrollSpeed: Number.isFinite(speed) ? Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(speed))) : DEFAULTS.scrollSpeed,
    notifications: o.notifications === true && globalThis.Notification?.permission === 'granted',
  };
}

function load() {
  try { return sanitize(JSON.parse(localStorage.getItem(KEY))); } catch { return { ...DEFAULTS }; }
}

export const settings = signal(load());

export function updateSettings(patch) {
  const next = sanitize({ ...settings.value, ...patch });
  settings.value = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* private mode */ }
}
