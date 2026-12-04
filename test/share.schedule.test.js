// When the sharer sends: the app's PublishSchedule and names rule, with the
// app's own cases (RelayTests.swift) and the names throttle.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isDue, namesDue, nextRevision, visible } from '../share/schedule.js';

test('state frames: at once on a new socket, at most ten a second, a second apart, 50 ms after a challenge', () => {
  assert.equal(isDue({ now: 0, lastSent: null, changed: false, challengedAt: null }), true);
  assert.equal(isDue({ now: 99, lastSent: 0, changed: true, challengedAt: null }), false);
  assert.equal(isDue({ now: 100, lastSent: 0, changed: true, challengedAt: null }), true);
  assert.equal(isDue({ now: 999, lastSent: 0, changed: false, challengedAt: null }), false);
  assert.equal(isDue({ now: 1000, lastSent: 0, changed: false, challengedAt: null }), true);
  assert.equal(isDue({ now: 149, lastSent: 0, changed: false, challengedAt: 100 }), false);
  assert.equal(isDue({ now: 150, lastSent: 0, changed: false, challengedAt: 100 }), true);
});

test('names: only with a revision, first on each socket, then on a change or a request, at most once in two seconds', () => {
  assert.equal(namesDue({ now: 0, revision: 0, namesSent: null, wantsNames: true }), false);
  assert.equal(namesDue({ now: 0, revision: 1, namesSent: null, wantsNames: false }), true);
  assert.equal(namesDue({ now: 1999, revision: 2, namesSent: { revision: 1, at: 0 }, wantsNames: false }), false);
  assert.equal(namesDue({ now: 2000, revision: 2, namesSent: { revision: 1, at: 0 }, wantsNames: false }), true);
  assert.equal(namesDue({ now: 5000, revision: 1, namesSent: { revision: 1, at: 0 }, wantsNames: false }), false);
  assert.equal(namesDue({ now: 5000, revision: 1, namesSent: { revision: 1, at: 0 }, wantsNames: true }), true);
});

test('the names revision wraps to 1, never to 0', () => {
  assert.equal(nextRevision(0), 1);
  assert.equal(nextRevision(0xfffe), 0xffff);
  assert.equal(nextRevision(0xffff), 1);
});

test('what shows includes the link and every listed input, dark ones too; ages are not a change', () => {
  const a = visible({ link: true, entries: [{ input: 1, lamps: 1, confirmedAtMs: 5 }, { input: 2, lamps: 0, confirmedAtMs: 5 }] });
  const b = visible({ link: true, entries: [{ input: 1, lamps: 1, confirmedAtMs: 900 }, { input: 2, lamps: 0, confirmedAtMs: 900 }] });
  assert.equal(a, b);
  assert.notEqual(a, visible({ link: true, entries: [{ input: 1, lamps: 1, confirmedAtMs: 5 }] }));
  assert.notEqual(a, visible({ link: false, entries: [{ input: 1, lamps: 1 }, { input: 2, lamps: 0 }] }));
});
