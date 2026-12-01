// The rail's sort modes and activity heat. Pure: imports only pure modules.
import { orderedSessions, groupSessions, railGroups } from './model.js';
import { stateClass } from './queue.js';

export const SORT_MODES = ['host', 'recent', 'status', 'project'];
export const SORT_LABEL = { host: 'Host', recent: 'Recent', status: 'Status', project: 'Project' };
export const SORT_TIP = {
  host: 'By host and folder, in your own order (drag to reorder)',
  recent: 'Most recently active first',
  status: 'Waiting for you first, then working, then the rest',
  project: 'By folder, across hosts, the busiest first',
};

const MIN = 60, HOUR = 3600, DAY = 86400;

// A terminal opened beside a claude session belongs to it: the rail lists it under that session
// (the card's terminals button), not as a session of its own.
export const parentOf = (model, s) => {
  const p = s.kind === 'shell' && s.parent ? model.sessions[s.parent] : null;
  return p && p.kind === 'claude' ? p : null;
};

// parent sid -> its terminals, in the drag order.
export function terminalsByParent(model) {
  const out = new Map();
  for (const s of orderedSessions(model)) {
    const p = parentOf(model, s);
    if (!p) continue;
    if (!out.has(p.id)) out.set(p.id, []);
    out.get(p.id).push(s);
  }
  return out;
}

// The sessions the rail lists: every one but the terminals that belong to a session.
const listed = (model) => orderedSessions(model).filter((s) => !parentOf(model, s));

// A session is live while it works or asks you something.
export const isLive = (s) => s.state !== 'unknown' && ['working', 'waiting'].includes(stateClass(s));

// Seconds since the session last did something: 0 while it is live.
export function idleFor(s, nowSec) {
  if (isLive(s)) return 0;
  return Math.max(0, nowSec - (s.state_since || s.created_at || nowSec));
}

// How long it has been left alone, for its tint: live, hot (< 15 min), warm (< 2 h), cool (< 1 day),
// cold (< 1 week), stale.
export function heat(s, nowSec) {
  if (isLive(s)) return 'live';
  const d = idleFor(s, nowSec);
  if (d < 15 * MIN) return 'hot';
  if (d < 2 * HOUR) return 'warm';
  if (d < DAY) return 'cool';
  if (d < 7 * DAY) return 'cold';
  return 'stale';
}

// Most recent first: live ones on top (asking before working), then by idle time.
function byActivity(nowSec) {
  const rank = (s) => (stateClass(s) === 'waiting' && isLive(s) ? 0 : isLive(s) ? 1 : 2);
  return (a, b) => rank(a) - rank(b) || idleFor(a, nowSec) - idleFor(b, nowSec)
    || (b.state_since ?? 0) - (a.state_since ?? 0) || (a.id < b.id ? -1 : 1);
}

const RECENT = [
  ['now', 'Now', (s, d) => isLive(s) || d < MIN],
  ['hour', 'Last hour', (s, d) => d < HOUR],
  ['today', 'Today', (s, d) => d < DAY],
  ['week', 'This week', (s, d) => d < 7 * DAY],
  ['older', 'Older', () => true],
];

const STATUS = [
  ['waiting', 'Waiting for you', (s) => s.state !== 'unknown' && stateClass(s) === 'waiting'],
  ['working', 'Working', (s) => s.state !== 'unknown' && stateClass(s) === 'working'],
  ['error', 'Error', (s) => s.state === 'error'],
  ['idle', 'Idle', (s) => s.state === 'idle' || s.state === 'needs_input'],
  ['reconnecting', 'Reconnecting', (s) => s.state === 'unknown'],
  ['stopped', 'Stopped', () => true],
];

function buckets(sessions, defs, nowSec, arg) {
  const out = defs.map(([key, title]) => ({ key, title, sessions: [] }));
  for (const s of [...sessions].sort(byActivity(nowSec))) {
    const d = idleFor(s, nowSec);
    out[defs.findIndex(([, , fits]) => fits(s, d, arg))].sessions.push(s);
  }
  return out.filter((g) => g.sessions.length);
}

const cwdKey = (cwd) => cwd.replace(/\/+$/, '') || cwd;

function byProject(sessions, nowSec) {
  const groups = new Map();
  for (const s of [...sessions].sort(byActivity(nowSec))) {
    const k = cwdKey(s.cwd);
    if (!groups.has(k)) groups.set(k, { key: k, title: k.split('/').pop() || k, path: k, sessions: [] });
    groups.get(k).sessions.push(s);
  }
  return [...groups.values()]; // in the order of their most recent session
}

// What the rail shows for `mode`. Host mode keeps the drag order and its host → folder nesting:
// { mode: 'host', hosts: [{ host, singles, repos }] }. The others are flat groups, after the
// sessions listed on their own (a folder with one session, as host mode does):
// { mode, singles: Session[], groups: [{ key, title, path?, sessions }] }.
export function railView(model, mode, nowSec) {
  const all = listed(model);
  switch (mode) {
    case 'recent': return { mode, singles: [], groups: buckets(all, RECENT, nowSec) };
    case 'status': return { mode, singles: [], groups: buckets(all, STATUS, nowSec) };
    case 'project': {
      const groups = byProject(all, nowSec);
      return { mode, singles: groups.filter((g) => g.sessions.length < 2).flatMap((g) => g.sessions), groups: groups.filter((g) => g.sessions.length >= 2) };
    }
    default:
      return {
        mode: 'host',
        hosts: groupSessions(all).map((h) => { const { singles, groups } = railGroups(h.groups); return { host: h.host, singles, repos: groups }; }),
      };
  }
}

// The order of rail arrows, Alt+digit jumps and the strip: the drag order in host mode (as
// before, the TUI's rail order), else the order the rail draws.
// A session's terminals are not in it: the rail lists them under that session.
export function railOrder(model, mode, nowSec) {
  if (!SORT_MODES.includes(mode) || mode === 'host') return listed(model);
  const v = railView(model, mode, nowSec);
  return [...v.singles, ...v.groups.flatMap((g) => g.sessions)];
}
