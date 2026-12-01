// The main menu (top bar): everything that is not about one session, in submenus. What is about a
// session is in its own menu (session-menu.js: right-click a card or a pane header).
import { html } from 'htm/preact';
import { model, focused } from '../store.js';
import { overlay, registry, runAction, hasAction } from '../palette.js';
import { settings, updateSettings, TEXT_SIZES } from '../settings.js';
import { SORT_MODES, SORT_LABEL } from '../railview.js';
import { openMenu, closeMenu, menu } from './menu.js';
import { openWizard } from './wizard.js';
import { openSearch } from './search.js';
import { openSnippets } from './snippets.js';
import { openHostPanel } from './hosts.js';
import { addonDecls, openPanel } from './panel.js';
import { signOut } from './palette.js';
import { showBoard, boardShown, setGridSize } from './session-actions.js';
import { maximized, toggleMaximize } from './maximize.js';

const sortedHosts = (m) => Object.values(m.hosts).sort((a, b) => (a.name === 'local' ? -1 : b.name === 'local' ? 1 : a.name.localeCompare(b.name)));

export function mainItems() {
  const m = model.value;
  const cfg = settings.value;
  const board = boardShown(m.layout);
  const panels = (addonDecls.value ?? []).flatMap((d) => (d.panels ?? []).map((p) => ({ label: p.title, run: () => openPanel({ addon: d.name, panel: p.id, sid: focused.value }) })));
  const extActions = registry.value.filter((c) => c.id.startsWith('ext:')).map((c) => ({ label: c.title, run: c.run }));
  return [
    { label: 'Sessions', icon: '●', testid: 'mm-sessions', submenu: [
      { label: 'New claude session…', keys: 'N', testid: 'mm-new-session', run: () => openWizard({ kind: 'claude' }) },
      { label: 'New terminal…', keys: 'T', testid: 'mm-new-terminal', run: () => openWizard({ kind: 'shell' }) },
      { sep: true },
      { label: 'Search conversations…', keys: '/', testid: 'mm-search', run: openSearch },
      { label: 'Next session that needs you', keys: 'A', run: () => runAction('next-attention') },
      { label: 'Prompt snippets…', run: openSnippets },
    ] },
    { label: 'View', icon: '▦', testid: 'mm-view', submenu: [
      { label: 'Board', checked: board, keys: 'Alt+G', testid: 'mm-board', run: () => { showBoard.value = !board; } },
      { label: 'Panes', submenu: [1, 2, 4].map((n) => ({ label: n === 1 ? 'One pane' : n === 2 ? 'Two panes' : 'Four panes', checked: !board && m.layout.grid === n, testid: `mm-grid-${n}`, run: () => setGridSize(n) })) },
      { label: 'Fill the window with the pane', checked: maximized.value !== null, keys: 'Alt+Shift+F', run: () => toggleMaximize() },
      { sep: true },
      { label: 'Order sessions by', testid: 'mm-sort', submenu: SORT_MODES.map((mode) => ({ label: SORT_LABEL[mode], checked: cfg.railSort === mode, testid: `mm-sort-${mode}`, run: () => updateSettings({ railSort: mode }) })) },
      { label: 'Session list as icons', checked: cfg.railCollapsed, run: () => updateSettings({ railCollapsed: !cfg.railCollapsed }) },
      { label: 'Text size', submenu: TEXT_SIZES.map((t) => ({ label: t[0].toUpperCase() + t.slice(1), checked: cfg.textSize === t, run: () => updateSettings({ textSize: t }) })) },
    ] },
    { label: 'Hosts', icon: '⇄', testid: 'mm-hosts', submenu: [
      ...sortedHosts(m).map((h) => ({ label: h.name, hint: h.connected ? 'connected' : h.connecting ? 'connecting' : 'offline', run: () => openHostPanel(h.name) })),
      { sep: true },
      { label: 'Add a host…', run: () => openHostPanel('') },
    ] },
    { sep: true },
    { label: 'Extensions…', icon: '◇', keys: 'Alt+I', testid: 'mm-extensions', run: () => { overlay.value = 'extensions'; } },
    { label: 'Extension actions', icon: '◇', submenu: extActions },
    { label: 'Addon panels', icon: '◫', submenu: panels },
    { label: 'Environment variables…', icon: '≡', keys: 'Alt+,', testid: 'mm-env', run: () => { overlay.value = 'env'; } },
    { label: 'Settings…', icon: '⚙', testid: 'mm-settings', run: () => { overlay.value = 'settings'; } },
    { sep: true },
    { label: 'Command palette', icon: '>', keys: 'K', run: () => { overlay.value = 'palette'; } },
    { label: 'Keys and help', icon: '?', keys: '?', run: () => { overlay.value = 'help'; } },
    hasAction('capture-keys') && { label: 'Capture all keys (fullscreen)', run: () => runAction('capture-keys') },
    { sep: true },
    { label: 'Sign out', icon: '⏏', testid: 'mm-sign-out', run: signOut },
  ];
}

export function MainMenuButton() {
  const open = menu.value?.id === 'main';
  const show = (e) => {
    if (open) { closeMenu(false); return; }
    const el = e.currentTarget;
    openMenu({ anchor: el.getBoundingClientRect() }, mainItems(), { id: 'main', label: 'Main menu', testid: 'main-menu', el });
  };
  return html`<button type="button" class="nav-btn menu-btn" data-testid="main-menu-btn" aria-haspopup="menu" aria-expanded=${open} title="Main menu"
    onClick=${show} onKeyDown=${(e) => { if (e.key === 'ArrowDown' && !open) { e.preventDefault(); show(e); } }}>
    <span class="menu-btn-bars" aria-hidden="true">☰</span>Menu
  </button>`;
}
