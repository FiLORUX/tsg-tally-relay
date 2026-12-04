// The sharer's one clock. Every confirmation, every age and every stamp comes
// from the monotonic clock (performance.now(), unfloored, so the reference
// Publisher's rounding up gives an exact upper bound on an age). The wall
// clock is read beside it for one purpose: to see the monotonic clock stop.
//
// On Linux performance.now() rests on CLOCK_MONOTONIC, which stops while the
// machine is suspended; on macOS libuv's clock stops in sleep too. The app's
// ContinuousClock does not. A table confirmed before such a halt would be
// sealed afterwards with ages that leave out the time asleep, and a viewer
// that anchors after the wake would place those confirmations as recent. So
// every read compares the two clocks' advance since the previous read, and a
// wall clock ahead by more than HALT_MS calls `onHalt` before the value is
// returned: in the same synchronous step, whatever path is reading.

/** The monotonic clock fell behind the wall clock by more than this between two reads. */
export const HALT_MS = 100;

/** Thrown by a sealing clock when a halt is found during the seal. */
export class ClockHalt extends Error {
  constructor() {
    super('monotonic clock halted');
    this.code = 'ECLOCKHALT';
  }
}

export class SharerClock {
  #monotonic;
  #wall;
  #onHalt;
  #lastMono = null;
  #lastWall = null;
  /** Rises by one on every halt found. */
  halts = 0;

  constructor({ monotonic = () => performance.now(), wall = () => Date.now(), onHalt = () => {} } = {}) {
    this.#monotonic = monotonic;
    this.#wall = wall;
    this.#onHalt = onHalt;
  }

  set onHalt(handler) {
    this.#onHalt = handler;
  }

  /** Monotonic milliseconds. A halt found here is handled before this returns. */
  now() {
    const mono = this.#monotonic();
    const wall = this.#wall();
    const previousMono = this.#lastMono;
    const previousWall = this.#lastWall;
    this.#lastMono = mono;
    this.#lastWall = wall;
    if (previousMono !== null) {
      const lostMs = wall - previousWall - (mono - previousMono);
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
