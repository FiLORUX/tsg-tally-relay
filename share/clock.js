// The sharer's one clock. Every confirmation, every age and every stamp comes
// from the monotonic clock (performance.now(), unfloored, so the reference
// Publisher's rounding up gives an exact upper bound on an age). A reference
// clock that counts time asleep is read beside it for one purpose: to see
// the monotonic clock stop.
//
// On Linux performance.now() rests on CLOCK_MONOTONIC, which stops while the
// machine is suspended; on macOS libuv's clock stops in sleep too. The app's
// ContinuousClock does not. A table confirmed before such a halt would be
// sealed afterwards with ages that leave out the time asleep, and a viewer
// that anchors after the wake would place those confirmations as recent. So
// every read compares the two clocks' advance since the previous read, and a
// reference ahead by more than HALT_MS calls `onHalt` before the value is
// returned: in the same synchronous step, whatever path is reading.
//
// The reference is the boot clock where Linux exposes it (CLOCK_BOOTTIME, in
// /proc/uptime, 10 ms resolution): it counts time asleep, is slewed with the
// monotonic clock and is never stepped, so it differs from it by suspends
// only. Elsewhere it is the wall clock, which a time daemon or an operator
// can step: a forward step then reads as a halt (the safe side), and a
// backward step during a suspend can hide one.

import { closeSync, openSync, readSync } from 'node:fs';

/** The monotonic clock fell behind the reference clock by more than this between two reads. */
export const HALT_MS = 100;

/**
 * CLOCK_BOOTTIME in milliseconds, read from `path` at every call through a
 * descriptor held open (a few microseconds a read); null where the file is
 * absent or does not hold a number.
 */
export function bootClock(path = '/proc/uptime') {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  const buffer = Buffer.alloc(64);
  const read = () => {
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return Number.parseFloat(buffer.toString('latin1', 0, length)) * 1000;
  };
  let first;
  try {
    first = read();
  } catch {
    first = Number.NaN;
  }
  if (!Number.isFinite(first)) {
    closeSync(fd);
    return null;
  }
  return read;
}

/** Thrown by a sealing clock when a halt is found during the seal. */
export class ClockHalt extends Error {
  constructor() {
    super('monotonic clock behind the reference clock');
    this.code = 'ECLOCKHALT';
  }
}

export class SharerClock {
  #monotonic;
  #reference;
  #onHalt;
  #lastMono = null;
  #lastReference = null;
  /** Rises by one on every halt found. */
  halts = 0;
  /** The clock the monotonic clock is compared with: 'boot' or 'wall'. */
  reference;

  /** `boot`: a boot clock (bootClock()), used in place of `wall` when given. */
  constructor({ monotonic = () => performance.now(), wall = () => Date.now(), boot = null, onHalt = () => {} } = {}) {
    this.#monotonic = monotonic;
    this.#reference = boot ?? wall;
    this.reference = boot ? 'boot' : 'wall';
    this.#onHalt = onHalt;
  }

  set onHalt(handler) {
    this.#onHalt = handler;
  }

  /** Monotonic milliseconds. A halt found here is handled before this returns. */
  now() {
    const mono = this.#monotonic();
    const reference = this.#reference();
    const previousMono = this.#lastMono;
    const previousReference = this.#lastReference;
    this.#lastMono = mono;
    this.#lastReference = reference;
    if (previousMono !== null) {
      const lostMs = reference - previousReference - (mono - previousMono);
      if (lostMs > HALT_MS) {
        this.halts += 1;
        this.#onHalt(lostMs);
      }
    }
    return mono;
  }

  /**
   * A clock for Publisher.state() and names(): it reads `now()`, and throws
   * if that read found a halt, so a table built before the halt is never
   * sealed with a stamp taken after it.
   */
  sealing() {
    return () => {
      const halts = this.halts;
      const value = this.now();
      if (this.halts !== halts) throw new ClockHalt();
      return value;
    };
  }
}
