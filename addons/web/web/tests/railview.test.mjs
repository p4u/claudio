import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyModel, applySnapshot } from '../app/model.js';
import { heat, idleFor, railView, railOrder, terminalsByParent, parentOf } from '../app/railview.js';

const NOW = 1_000_000;
const S = (id, o = {}) => ({ id, host: 'local', kind: 'claude', cwd: '/w/a', label: id, state: 'idle', created_at: 1, state_since: NOW, ...o });
const model = (sessions, order = []) => applySnapshot(emptyModel(), { hosts: [], sessions, order });
const ids = (list) => list.map((s) => s.id);

test('heat: live while working or asking, then by idle time', () => {
  assert.equal(heat(S('a', { state: 'working', state_since: 0 }), NOW), 'live');
  assert.equal(heat(S('a', { state: 'needs_approval', state_since: 0 }), NOW), 'live');
  assert.equal(heat(S('a', { state_since: NOW - 60 }), NOW), 'hot');
  assert.equal(heat(S('a', { state_since: NOW - 3600 }), NOW), 'warm');
  assert.equal(heat(S('a', { state_since: NOW - 5 * 3600 }), NOW), 'cool');
  assert.equal(heat(S('a', { state_since: NOW - 3 * 86400 }), NOW), 'cold');
  assert.equal(heat(S('a', { state: 'exited', state_since: NOW - 30 * 86400 }), NOW), 'stale');
  // an idle_prompt needs_input is not live: it just sits at its prompt
  assert.equal(heat(S('a', { state: 'needs_input', attention: { kind: 'idle_prompt' }, state_since: NOW - 60 }), NOW), 'hot');
  // a disconnected host's session is not live, whatever it last did
  assert.equal(idleFor(S('a', { state: 'unknown', state_since: NOW - 10 }), NOW), 10);
});

test('recent: live ones first (asking before working), then buckets by idle time', () => {
  const m = model([
    S('old', { state_since: NOW - 10 * 86400 }),
    S('work', { state: 'working', state_since: NOW - 5 }),
    S('ask', { state: 'needs_approval', state_since: NOW - 500 }),
    S('min', { state_since: NOW - 120 }),
    S('day', { state_since: NOW - 7200 }),
    S('week', { state_since: NOW - 2 * 86400 }),
  ]);
  const v = railView(m, 'recent', NOW);
  assert.deepEqual(v.groups.map((g) => [g.key, ids(g.sessions)]), [
    ['now', ['ask', 'work']], ['hour', ['min']], ['today', ['day']], ['week', ['week']], ['older', ['old']],
  ]);
  assert.deepEqual(ids(railOrder(m, 'recent', NOW)), ['ask', 'work', 'min', 'day', 'week', 'old']);
});

test('status: waiting, working, error, idle, reconnecting, stopped; empty groups are left out', () => {
  const m = model([
    S('x', { state: 'exited', dormant: true }), S('i'), S('e', { state: 'error' }),
    S('w', { state: 'working' }), S('q', { state: 'needs_input', attention: { kind: 'ask_user_question' } }),
    S('u', { state: 'unknown' }),
  ]);
  assert.deepEqual(railView(m, 'status', NOW).groups.map((g) => [g.key, ids(g.sessions)]), [
    ['waiting', ['q']], ['working', ['w']], ['error', ['e']], ['idle', ['i']], ['reconnecting', ['u']], ['stopped', ['x']],
  ]);
});

test('project: a group per folder across hosts with two sessions or more, the most recently active first', () => {
  const m = model([
    S('a1', { cwd: '/w/a/', state_since: NOW - 9000 }),
    S('b1', { cwd: '/w/b', host: 'z6', state_since: NOW - 100 }),
    S('a2', { cwd: '/w/a', host: 'z6', state_since: NOW - 50 }),
    S('c1', { cwd: '/w/c', state_since: NOW - 99999 }),
  ]);
  const v = railView(m, 'project', NOW);
  assert.deepEqual(v.groups.map((g) => [g.title, g.path, ids(g.sessions)]), [['a', '/w/a', ['a2', 'a1']]]);
  assert.deepEqual(ids(v.singles), ['b1', 'c1'], 'a folder with one session is listed on its own, most recent first');
  assert.deepEqual(ids(railOrder(m, 'project', NOW)), ['b1', 'c1', 'a2', 'a1']);
});

test('host mode keeps the drag order for keys, and an unknown mode falls back to it', () => {
  const m = model([S('a', { state_since: NOW - 9999 }), S('b')], ['b', 'a']);
  assert.equal(railView(m, 'host', NOW).mode, 'host');
  assert.deepEqual(ids(railOrder(m, 'host', NOW)), ['b', 'a']);
  assert.deepEqual(ids(railOrder(m, 'bogus', NOW)), ['b', 'a']);
  assert.equal(railView(m, 'bogus', NOW).mode, 'host');
});

test('host mode nests folders with two sessions or more under their host', () => {
  const m = model([S('a', { cwd: '/w/x' }), S('b', { cwd: '/w/x' }), S('c', { cwd: '/w/y' }), S('d', { host: 'z6' })]);
  const v = railView(m, 'host', NOW);
  assert.deepEqual(v.hosts.map((h) => [h.host, ids(h.singles), h.repos.map((g) => [g.cwd, ids(g.sessions)])]), [
    ['local', ['c'], [['/w/x', ['a', 'b']]]], ['z6', ['d'], []],
  ]);
});

test('a terminal opened beside a claude session is listed under it, not on its own', () => {
  const m = model([
    S('c', { state_since: NOW - 10 }),
    S('t1', { kind: 'shell', parent: 'c' }),
    S('t2', { kind: 'shell', parent: 'c', state: 'exited' }),
    S('free', { kind: 'shell' }), // a terminal of its own
    S('orphan', { kind: 'shell', parent: 'gone' }), // its session is gone: on its own
    S('t3', { kind: 'shell', parent: 'free' }), // a parent that is not a claude session: on its own
  ], ['c', 't1', 't2', 'free', 'orphan', 't3']);
  assert.deepEqual(ids(railOrder(m, 'host', NOW)), ['c', 'free', 'orphan', 't3']);
  assert.deepEqual(ids(railOrder(m, 'recent', NOW)).sort(), ['c', 'free', 'orphan', 't3']);
  const v = railView(m, 'host', NOW);
  assert.deepEqual(v.hosts[0].singles.length + v.hosts[0].repos.flatMap((g) => g.sessions).length, 4);
  assert.deepEqual([...terminalsByParent(m)].map(([p, ts]) => [p, ids(ts)]), [['c', ['t1', 't2']]]);
  assert.equal(parentOf(m, m.sessions.t1).id, 'c');
  assert.equal(parentOf(m, m.sessions.orphan), null);
});
