// The rail: sessions by host and folder (draggable), by recent activity, by status or by project.
// A static list: every card has the same fixed size; its tint says how long it has been left alone.
import { html } from 'htm/preact';
import { signal } from '@preact/signals';
import { model, selected, focused, fresh, req } from '../store.js';
import { orderedSessions, applyEvent } from '../model.js';
import { SORT_MODES, SORT_LABEL, SORT_TIP, railView, railOrder, heat, idleFor, isLive } from '../railview.js';
import { settings, updateSettings } from '../settings.js';
import { moveBefore } from '../panes.js';
import { HostChip, attentionCount } from './topbar.js';
import { stateClass } from '../queue.js';
import { Glyph, ago, now, tone, STATE_NAME } from './glyph.js';
import { infoProps, hideInfo } from './info.js';
import { mergeHandlers } from '../props.js';
import { openSession, openAndEnter } from './session-actions.js';
import { openSessionMenu, TerminalsButton } from './session-menu.js';
import { contextKey } from '../keymap.js';

export const SID_TYPE = 'application/x-claudio-sid';
const dropMark = signal(null); // {sid, after}

// Collapsed groups survive reloads.
const COLLAPSED_KEY = 'claudio.collapsed';
function loadCollapsed() {
  try { return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY)) ?? []); } catch { return new Set(); }
}
const collapsed = signal(loadCollapsed());
function toggleGroup(key, open) {
  const next = new Set(collapsed.value);
  if (open) next.delete(key); else next.add(key);
  collapsed.value = next;
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next])); } catch { /* private mode */ }
}

export function reorder(sid, target, after) {
  const ids = orderedSessions(model.value).map((s) => s.id);
  let before = target;
  if (after) before = ids[ids.indexOf(target) + 1] ?? null;
  const next = moveBefore(ids, sid, before);
  if (next.join() === ids.join()) return;
  model.value = applyEvent(model.value, { ev: 'order', sids: next });
  req('session.order', { sids: next }).catch(() => {});
}

const attnLine = (s) => (s.attention ? [s.attention.message, s.attention.detail].filter(Boolean).join(' · ') : '');

// A drag that carries the session id (board rows use only this; the rail adds its reorder targets).
export function dragSource(s) {
  const { draggable, onDragStart, onDragEnd } = dragProps(s);
  return { draggable, onDragStart, onDragEnd };
}

function dragProps(s, mark) {
  return {
    draggable: 'true',
    onDragStart: (e) => { e.dataTransfer.setData(SID_TYPE, s.id); e.dataTransfer.setData('text/plain', s.label); e.dataTransfer.effectAllowed = 'copyMove'; },
    onDragOver: (e) => {
      if (!e.dataTransfer.types.includes(SID_TYPE) || settings.value.railSort !== 'host') return;
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      if (dropMark.value?.sid !== s.id || dropMark.value.after !== after) dropMark.value = { sid: s.id, after };
    },
    onDragLeave: () => { if (dropMark.value?.sid === s.id) dropMark.value = null; },
    onDrop: (e) => {
      const sid = e.dataTransfer.getData(SID_TYPE);
      const after = dropMark.value?.after ?? false;
      dropMark.value = null;
      if (!sid || settings.value.railSort !== 'host') return;
      e.preventDefault();
      reorder(sid, s.id, after);
    },
    onDragEnd: () => { dropMark.value = null; },
  };
}

// Enter opens the session and puts the keyboard in its terminal; Space only opens it; the
// context-menu key (or Shift+F10) opens its menu.
const cardKeys = (s) => (e) => {
  if (e.target !== e.currentTarget) return; // its terminals button
  if (contextKey(e)) { e.preventDefault(); hideInfo(); openSessionMenu(s, { el: e.currentTarget }); }
  else if (e.key === 'Enter') { e.preventDefault(); openAndEnter(s.id); }
  else if (e.key === ' ') { e.preventDefault(); openSession(s.id); }
};

// A right click opens the session's menu at the pointer.
const cardMenu = (s) => (e) => { hideInfo(); openSessionMenu(s, { e }); };

// The row that has the keyboard: the session of the focused pane (the rail's own pick when no pane shows one).
const pickedSid = () => focused.value ?? selected.value;

// One fixed-height line: state icon, name, host (only with more than one host), age. Everything
// else is in the hover info.
const nowSec = () => Math.floor(now.value / 1000);

// The age's tooltip: how long it has been in its state, or left alone.
function ageTip(s, t) {
  if (isLive(s)) return `${STATE_NAME[s.state] ?? s.state} for ${ago(s.state_since, t * 1000)}`;
  const d = idleFor(s, t);
  return d ? `last active ${ago(t - d, t * 1000)} ago` : '';
}

function SessionCard({ s, multiHost }) {
  const t = nowSec();
  const mark = dropMark.value?.sid === s.id ? (dropMark.value.after ? 'after' : 'before') : null;
  const current = pickedSid() === s.id;
  const pane = model.value.layout.panes.indexOf(s.id);
  const shown = !current && pane >= 0; // on screen in another pane
  const multi = model.value.layout.panes.length > 1;
  return html`<div class="card" role="button" tabindex="0" data-testid="session-card" data-sid=${s.id} data-shown=${shown} data-pane=${pane >= 0 && multi ? pane + 1 : null} data-state=${s.state} data-class=${stateClass(s)} data-kind=${s.kind} data-tone=${tone(s)} data-heat=${heat(s, t)}
    data-fresh=${!!fresh.value[s.id]} data-drop=${mark} data-selected=${selected.value === s.id} aria-current=${current}
    onClick=${() => openSession(s.id)} onKeyDown=${cardKeys(s)} onContextMenu=${cardMenu(s)} ...${mergeHandlers(dragProps(s), infoProps(s))}>
    <${Glyph} s=${s} /><span class="card-label">${s.label}</span>
    ${s.dormant ? html`<span class="chip chip-quiet">dormant</span>` : null}
    ${multiHost ? html`<span class="chip" title=${`host ${s.host}`}>${s.host}</span>` : null}${pane >= 0 && multi ? html`<span class="card-pane" data-testid="card-pane" title=${`shown in pane ${pane + 1}`}>${pane + 1}</span>` : null}<${TerminalsButton} s=${s} /><span class="card-age" title=${ageTip(s, t)}>${ago(s.state_since, now.value)}</span>
  </div>`;
}

// The 56 px strip: a state glyph per session and the number waiting. Hover shows the name, a click opens.
function RailStrip({ all }) {
  const waiting = attentionCount(model.value);
  return html`<nav class="rail rail-strip" data-testid="rail" data-collapsed="true" aria-label="Sessions">
    <div class="strip-head" title=${`${waiting} waiting for you`}><span class="strip-count" data-testid="queue-count" data-waiting=${waiting > 0} aria-live="polite">${waiting}</span></div>
    ${all.map((s) => {
      const attn = attnLine(s);
      const mark = dropMark.value?.sid === s.id ? (dropMark.value.after ? 'after' : 'before') : null;
      return html`<button type="button" key=${s.id} class="strip-card" data-testid="session-card" data-compact="true" data-sid=${s.id} data-state=${s.state} data-class=${stateClass(s)} data-kind=${s.kind} data-tone=${tone(s)} data-heat=${heat(s, nowSec())}
        data-fresh=${!!fresh.value[s.id]} data-drop=${mark} data-selected=${selected.value === s.id} aria-current=${pickedSid() === s.id}
        aria-label=${`${s.label} on ${s.host}${attn ? `: ${attn}` : ''}`}
        onClick=${() => openSession(s.id)} onKeyDown=${(e) => { if (contextKey(e)) { e.preventDefault(); openSessionMenu(s, { el: e.currentTarget }); } else if (e.key === 'Enter') { e.preventDefault(); openAndEnter(s.id); } }} onContextMenu=${cardMenu(s)} ...${mergeHandlers(dragProps(s), infoProps(s))}>
        <${Glyph} s=${s} />
      </button>`;
    })}
  </nav>`;
}

// The sort switch: a row of mono tabs under the heading.
function SortTabs({ current }) {
  return html`<div class="rail-sort" role="tablist" aria-label="Order sessions by" data-testid="rail-sort">
    ${SORT_MODES.map((m) => html`<button type="button" role="tab" key=${m} class="rail-sort-tab" data-testid=${`rail-sort-${m}`}
      aria-selected=${current === m} title=${SORT_TIP[m]} onClick=${() => updateSettings({ railSort: m })}>${SORT_LABEL[m]}</button>`)}
  </div>`;
}

const cards = (list, multiHost) => html`<div class="cards">${list.map((s) => html`<${SessionCard} key=${s.id} s=${s} multiHost=${multiHost} />`)}</div>`;

// A collapsible group of the recent, status and project views.
function FlatGroup({ mode, g, multiHost, sub }) {
  const key = `sort:${mode}:${g.key}`; // never a host's (`host`, `host:/abs/cwd`) key
  return html`<details class="host-group flat-group" data-testid="rail-group" data-group=${g.key} data-mode=${mode} open=${!collapsed.value.has(key)} key=${key}
    onToggle=${(e) => { if (e.target === e.currentTarget) toggleGroup(key, e.currentTarget.open); }}>
    <summary><div class="host-title" title=${g.path ?? ''}><span class="group-mark" data-mode=${mode} data-group=${g.key}></span><span class="group-name">${g.title}</span>${sub ? html`<span class="group-sub">${sub}</span>` : null}<span class="count">${g.sessions.length}</span></div></summary>
    ${cards(g.sessions, multiHost)}
  </details>`;
}

// A project group names its hosts when they are not all the same one.
const hostsOf = (g) => { const hs = [...new Set(g.sessions.map((s) => s.host))]; return hs.length > 1 || hs[0] !== 'local' ? hs.join(' · ') : ''; };

export function Rail({ strip = false }) {
  const m = model.value;
  const sort = settings.value.railSort;
  const t = nowSec();
  if (strip) return html`<${RailStrip} all=${railOrder(m, sort, t)} />`;
  const total = railOrder(m, sort, t).length; // a session's terminals are not counted on their own
  const v = railView(m, sort, t);
  const multiHost = Object.keys(m.hosts).filter((n) => m.hosts[n].connected).length > 1;
  return html`<nav class="rail" data-testid="rail" data-sort=${v.mode} aria-label="Sessions">
    <section class="rail-section" style="padding-bottom:0"><div class="section-head"><span>Sessions</span><span class="count">${total}</span></div><${SortTabs} current=${v.mode} /></section>
    <div class="rail-groups">
      ${total === 0 ? html`<p class="rail-empty">No sessions yet.</p>` : null}
      ${v.mode !== 'host' && v.singles.length ? cards(v.singles, multiHost) : null}
      ${v.mode !== 'host'
        ? v.groups.map((g) => html`<${FlatGroup} key=${g.key} mode=${v.mode} g=${g} multiHost=${multiHost} sub=${v.mode === 'project' ? hostsOf(g) : ''} />`)
        : v.hosts.map(({ host, singles, repos }) => html`<details class="host-group" open=${!collapsed.value.has(host)} key=${host}
        onToggle=${(e) => { if (e.target === e.currentTarget) toggleGroup(host, e.currentTarget.open); }}>
        <summary><div class="host-title">${m.hosts[host] ? html`<${HostChip} host=${m.hosts[host]} />` : host}<span class="count">${singles.length + repos.reduce((n, g) => n + g.sessions.length, 0)}</span></div></summary>
        ${singles.length ? cards(singles, multiHost) : null}
        ${repos.map((g) => html`<details class="cwd-group" open=${!collapsed.value.has(`${host}:${g.cwd}`)} key=${g.cwd}
          onToggle=${(e) => { if (e.target === e.currentTarget) toggleGroup(`${host}:${g.cwd}`, e.currentTarget.open); }}>
          <summary><div class="cwd-title" title=${g.cwd}><span></span><span>${g.label}</span><span class="count">${g.sessions.length}</span></div></summary>
          ${cards(g.sessions, multiHost)}
        </details>`)}
      </details>`)}
    </div>
  </nav>`;
}
