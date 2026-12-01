// What a session offers: its right-click menu (rail card, pane header, board row) and the dropdown
// of the terminals that belong to it. The menus themselves are menu.js's.
import { html } from 'htm/preact';
import { model, selected, req } from '../store.js';
import { runAction, hasAction } from '../palette.js';
import { terminalsByParent, parentOf } from '../railview.js';
import { copyText } from '../clipboard.js';
import { openMenu, closeMenu, menu } from './menu.js';
import { toast } from './toasts.js';
import { openCompose } from './composer.js';
import { openEnv } from './env.js';
import {
  openSession, openAndEnter, dropSession, closePane, renameSession, killSession,
  restartSession, resumeSession, openTerminalTab,
} from './session-actions.js';

const isDown = (s) => s.dormant || s.state === 'exited';

async function copy(what, text) {
  if (await copyText(text)) toast({ text: `Copied the ${what}.`, level: 'info' });
  else toast({ text: 'The browser refused to copy.', level: 'warn' });
}

// The terminals of claude session `s`: go to one, or open another.
export function terminalItems(s) {
  const terms = terminalsByParent(model.value).get(s.id) ?? [];
  return [
    ...terms.map((t) => ({ label: t.label, hint: t.state === 'exited' ? 'exited' : t.cwd === s.cwd ? null : t.cwd.split('/').pop(), icon: '$', testid: 'term-item', run: () => openAndEnter(t.id) })),
    terms.length ? { sep: true } : null,
    { label: 'New terminal beside', icon: '+', keys: 'Alt+C', testid: 'term-new', run: () => { const cur = model.value.sessions[s.id]; if (cur) openTerminalTab(cur); } },
  ];
}

// The claude sessions terminal `s` could belong to: on its host, its own folder first.
function parentItems(s) {
  const all = Object.values(model.value.sessions).filter((c) => c.kind === 'claude' && c.host === s.host);
  all.sort((a, b) => (b.cwd === s.cwd) - (a.cwd === s.cwd) || a.label.localeCompare(b.label));
  return all.map((c) => ({ label: c.label, hint: c.cwd === s.cwd ? 'same folder' : c.cwd.split('/').pop(), testid: 'parent-item',
    run: () => req('session.parent', { sid: s.id, parent: c.id }).catch(() => {}) }));
}

// Every action on session `s`, in groups: open it, work in it, look at it, copy, manage it.
export function sessionItems(s) {
  const m = model.value;
  const claude = s.kind === 'claude';
  const lay = m.layout;
  const pane = lay.panes.indexOf(s.id);
  // Each action reads the session as it is when it runs (another tab may have renamed or moved it).
  const on = (fn) => () => { const cur = model.value.sessions[s.id]; if (cur) fn(cur); };
  const drawerItem = (action, label, keys) => hasAction(action) && { label, keys, testid: `menu-${action}`, run: () => { selected.value = s.id; runAction(action, s.id); } };
  return [
    { label: 'Open', icon: '↗', keys: 'Enter', testid: 'menu-open', run: () => openAndEnter(s.id) },
    lay.grid > 1 && { label: 'Open in pane', icon: '▦', submenu: Array.from({ length: lay.grid }, (_, i) => ({ label: `Pane ${i + 1}${lay.panes[i] ? ` · ${m.sessions[lay.panes[i]]?.label ?? ''}` : ' · empty'}`, checked: pane === i, run: () => dropSession(i, s.id) })) },
    { sep: true },
    claude && !isDown(s) && { label: 'Compose a prompt…', icon: '✎', keys: 'Alt+O', testid: 'menu-compose', run: () => { openSession(s.id); openCompose(s.id); } },
    claude && { label: 'Terminals', icon: '$_', testid: 'menu-terminals', submenu: terminalItems(s) },
    !claude && !parentOf(m, s) && { label: 'Put under a session', icon: '↳', testid: 'menu-parent', submenu: parentItems(s) },
    { sep: true },
    claude && drawerItem('reader', 'Reader: last answers', 'Alt+U'),
    claude && drawerItem('changes', 'Git changes', null),
    claude && drawerItem('history', 'History', 'Alt+L'),
    drawerItem('session', 'Session info', null),
    claude && drawerItem('stats', 'Addon stats', 'Alt+S'),
    claude && { label: 'Environment variables…', icon: '≡', testid: 'menu-env', run: () => openEnv(s.id) },
    { sep: true },
    { label: 'Copy', icon: '⧉', testid: 'menu-copy', submenu: [
      { label: 'Folder path', hint: s.cwd, testid: 'copy-cwd', run: () => copy('folder path', s.cwd) },
      s.branch && { label: 'Branch', hint: s.branch, run: () => copy('branch', s.branch) },
      claude && s.claude_session_id && { label: 'Conversation id', testid: 'copy-conversation', run: () => copy('conversation id', s.claude_session_id) },
      { label: 'Session id', testid: 'copy-sid', run: () => copy('session id', s.id) },
    ] },
    { sep: true },
    { label: 'Rename…', icon: '✎', keys: 'Alt+R', testid: 'menu-rename', run: on(renameSession) },
    claude && (isDown(s)
      ? { label: 'Resume', icon: '↻', testid: 'menu-resume', run: on(resumeSession) }
      : { label: 'Restart and resume', icon: '↻', keys: 'Alt+E', testid: 'menu-restart', run: on((c) => restartSession(c, false)) }),
    claude && { label: 'Restart with a new conversation', icon: '✦', testid: 'menu-restart-new', run: on((c) => restartSession(c, true)) },
    // The pane it is in when the item runs: never another session's.
    pane >= 0 && { label: 'Close pane', icon: '✕', hint: 'keeps running', testid: 'menu-close-pane', run: () => { const at = model.value.layout.panes.indexOf(s.id); if (at >= 0) closePane(at); } },
    { label: 'Stop session…', icon: '⏻', keys: 'Alt+X', danger: true, testid: 'menu-kill', run: on(killSession) },
  ];
}

// The session menu of `s`, at the pointer (`e` a contextmenu event) or under/at element `el`.
export function openSessionMenu(s, { e = null, el = null } = {}) {
  e?.preventDefault();
  e?.stopPropagation();
  const at = e && e.clientX + e.clientY > 0 ? { x: e.clientX, y: e.clientY } : { anchor: el.getBoundingClientRect() };
  openMenu(at, sessionItems(s), { id: `session:${s.id}`, sid: s.id, label: `${s.label} actions`, testid: 'session-menu', el: el ?? e?.currentTarget ?? null });
}

// The card's button for the terminals of `s` (none: no button). A click opens their dropdown.
export function TerminalsButton({ s }) {
  const terms = terminalsByParent(model.value).get(s.id);
  if (!terms?.length) return null;
  const open = menu.value?.id === `terms:${s.id}`;
  const live = terms.filter((t) => t.state !== 'exited').length;
  const show = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (open) { closeMenu(false); return; }
    const el = e.currentTarget;
    openMenu({ anchor: el.getBoundingClientRect() }, terminalItems(s), { id: `terms:${s.id}`, sid: s.id, label: `Terminals of ${s.label}`, testid: 'terms-menu', el });
  };
  return html`<button type="button" class="card-terms" data-testid="card-terms" aria-haspopup="menu" aria-expanded=${open}
    title=${`${terms.length} terminal${terms.length === 1 ? '' : 's'} of ${s.label}`} aria-label=${`${terms.length} terminals`}
    draggable="false" onPointerDown=${(e) => e.stopPropagation()} onClick=${show} onKeyDown=${(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); } }}>
    <span aria-hidden="true">$</span><span class="card-terms-n" data-live=${live > 0}>${terms.length}</span><span class="card-terms-caret" aria-hidden="true">▾</span>
  </button>`;
}
