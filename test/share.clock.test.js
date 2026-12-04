// The halt check of the sharer's clock against a reference that counts time
// asleep. On Linux the reference is the boot clock (CLOCK_BOOTTIME, from
// /proc/uptime), which a time daemon never steps; elsewhere it is the wall
// clock, which can be stepped. Each scripted event advances the monotonic,
// wall and boot clocks by the milliseconds given.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { bootClock, SharerClock } from '../share/clock.js';

/** The halts found over `events` ([mono, wall, boot] advances), with or without a boot clock. */
function halts(events, { withBoot = true } = {}) {
  let mono = 1000;
  let wall = 1_800_000_000_000;
  let boot = 5000;
  const found = [];
  const clock = new SharerClock({
    monotonic: () => mono, wall: () => wall, boot: withBoot ? () => boot : null, onHalt: (lostMs) => found.push(lostMs),
  });
  clock.now();
  for (const [m, w, b] of events) {
    mono += m;
    wall += w;
    boot += b;
    clock.now();
  }
  return { found, reference: clock.reference };
}

describe('the halt check', () => {
  test('a forward step of the wall clock is not a halt where the boot clock is read', () => {
    assert.deepEqual(halts([[50, 50, 50], [0, 2000, 0], [50, 50, 50]]), { found: [], reference: 'boot' });
  });

  test('a suspend is found though the wall clock was stepped back over it', () => {
    assert.deepEqual(halts([[50, 50, 50], [0, -1000, 4000], [50, 50, 50]]).found, [4000]);
  });

  test('a suspend with a true wall clock is found, and one of half a second', () => {
    assert.deepEqual(halts([[50, 50, 50], [0, 4000, 4000], [50, 50, 50]]).found, [4000]);
    assert.deepEqual(halts([[50, 50, 50], [0, 500, 500]]).found, [500]);
  });

  test('the boot clock read in 10 ms steps is no halt', () => {
    assert.deepEqual(halts([[50, 50, 60], [50, 50, 40], [50, 50, 50], [5, 5, 10], [5, 5, 0]]).found, []);
  });

  test('without a boot clock the wall clock is the reference, and its step reads as a halt', () => {
    assert.deepEqual(halts([[50, 50, 50], [0, 2000, 0]], { withBoot: false }), { found: [2000], reference: 'wall' });
  });

  test('bootClock reads the first field of /proc/uptime in milliseconds, and is null where there is none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tally-uptime-'));
    try {
      const path = join(dir, 'uptime');
      writeFileSync(path, '123.45 678.90\n');
      assert.equal(bootClock(path)(), 123_450);
      assert.equal(bootClock(join(dir, 'absent')), null);
      writeFileSync(path, 'not a number\n');
      assert.equal(bootClock(path), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('on this host the boot clock, where there is one, rises with the monotonic clock', { skip: bootClock() === null ? 'no /proc/uptime' : false }, async () => {
    const boot = bootClock();
    const b0 = boot();
    const m0 = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const drift = boot() - b0 - (performance.now() - m0);
    assert.ok(Math.abs(drift) <= 20, `boot clock off the monotonic clock by ${drift} ms over 300 ms`);
  });
});
