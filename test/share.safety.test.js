// The safety rule with the headless sharer in the loop: a viewer never shows a
// colour its source did not confirm within three seconds of real time. The
// sharer's engine, the reference Publisher (through the engine) and the
// reference Viewer run against simulated clocks: the sharer's monotonic and
// wall clocks, which can halt (a suspended host), stall (a stopped event
// loop) or run fast (a disciplined Linux clock); a receive queue in which
// packets wait while the sharer does not run; and a relay that delays,
// loses and duplicates. Nothing here waits in real time.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { toHex } from '../protocol/bytes.js';
import { decodeHeader, decodeNames, decodeState, encodeChallenge } from '../protocol/codec.js';
import { FRESHNESS_MS, LAMP_GREEN, LAMP_RED, LAMP_YELLOW, MAX_FRAME_BYTES, TYPE_NAMES } from '../protocol/constants.js';
import { frameKey, open, roomIdFor } from '../protocol/crypto.js';
import { Viewer } from '../protocol/guard.js';
import { SharerClock } from '../share/clock.js';
import { AGE_PAD_MS, Engine, STALL_MS } from '../share/engine.js';
import { describe as describeStatus, line } from '../share/screen.js';
import { TslSource } from '../share/source.js';
import { Mapping } from '../share/tsl.js';

const ROOM_SECRET = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
const ROOM_ID = await roomIdFor(Uint8Array.from({ length: 32 }, (_, i) => i));
const CODE = { roomSecret: ROOM_SECRET, roomId: ROOM_ID };

/** A small seeded generator, so a failure can be run again. */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A TSL 5.0 packet whose one display message the default mapping reads as `lamps`. */
function packetFor(input, lamps, label = '') {
  const control = (lamps & LAMP_RED ? 0x10 : 0) | (lamps & LAMP_GREEN ? 0x02 : 0) | (lamps & LAMP_YELLOW ? 0x0c : 0) | 0xc0;
  const text = new TextEncoder().encode(label);
  const bytes = new Uint8Array(12 + text.length);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, bytes.length - 2, true);
  view.setUint16(6, input, true);
  view.setUint16(8, control, true);
  view.setUint16(10, text.length, true);
  bytes.set(text, 12);
  return bytes;
}

/**
 * The world. `t` is real time in milliseconds. The sharer runs in turns of
 * its event loop: a tick when its interval timer is due (on its monotonic
 * clock), the reads of its receive queue in batches of 32, then its
 * setImmediate callbacks. The viewer and the network keep running while the
 * sharer is halted or stalled.
 */
class World {
  t = 0;
  mono = 9_000_000;
  wall = 1_800_000_000_000;
  running = true;
  halted = false;
  queue = [];
  inflight = [];
  immediates = [];
  truth = [];
  frames = [];
  events = [];
  lastTickMono = null;
  #nonces = 0;

  constructor({ seed = 1, sharerPpm = 0, viewerPpm = 0, up = 40, down = 40, viewers = 1, watching = true, ...options } = {}) {
    this.watching = watching;
    this.rnd = seeded(seed);
    this.rate = sharerPpm / 1e6;
    this.viewerRate = viewerPpm / 1e6;
    this.up = typeof up === 'function' ? up : () => up;
    this.down = typeof down === 'function' ? down : () => down;
    this.initialViewers = viewers;
    this.options = options;
    this.clock = new SharerClock({ monotonic: () => this.mono, wall: () => this.wall });
    this.source = new TslSource({ mapping: new Mapping() });
    this.engine = this.#engine();
    this.viewer = new Viewer({ roomSecret: ROOM_SECRET, roomId: ROOM_ID, startedMs: this.V() });
    this.socket = this.#socket();
  }

  #engine() {
    const random = (n) => Uint8Array.from({ length: n }, () => Math.floor(this.rnd() * 256));
    return new Engine({
      clock: this.clock,
      source: this.source,
      random,
      setImmediate: (fn) => this.immediates.push(fn),
      timers: { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0 },
      onEvent: (event) => this.events.push(event),
      ...this.options,
    });
  }

  #socket() {
    return { send: async (bytes) => this.#frame(bytes) };
  }

  #frame(bytes) {
    this.frames.push({ t: this.t, bytes });
    this.relay('viewer', bytes);
  }

  /**
   * `attachOnChallenge`: the relay accepts the sharer just as the viewer's
   * first challenge reaches it, so the first frame answers it at once.
   */
  async start({ attachOnChallenge = false } = {}) {
    this.engine.useCode(CODE);
    await this.engine.settled();
    if (attachOnChallenge) {
      this.attachOnChallenge = true;
      return;
    }
    this.engine.attach(this.socket, this.initialViewers);
    await this.engine.settled();
  }

  /** The viewer's own clock: integer milliseconds, its own origin and rate. */
  V() {
    return Math.floor(7000 + this.t * (1 + this.viewerRate));
  }

  relay(to, message) {
    this.inflight.push({ at: this.t + (to === 'viewer' ? this.down() : this.up()), to, message });
  }

  /** A packet leaves the sender now; it waits in the sharer's receive queue until read. */
  send(input, lamps, { address = '192.0.2.20', label = '' } = {}) {
    this.queue.push({ bytes: packetFor(input, lamps, label), address });
    this.truth.push({ input, lamps, t: this.t });
  }

  /** One turn of the sharer's loop at the present instant. */
  #turn({ readsFirst }) {
    const tickDue = this.lastTickMono === null || this.mono - this.lastTickMono >= 50;
    const tick = () => {
      if (!tickDue) return;
      this.lastTickMono = this.mono;
      this.engine.tick();
    };
    if (!readsFirst) tick();
    for (const { bytes, address } of this.queue.splice(0, 32)) {
      const at = this.engine.read();
      if (at !== null) this.engine.packet(bytes, address, at);
    }
    for (let i = 0; i < this.inflight.length; ) {
      const item = this.inflight[i];
      if (item.to === 'sharer' && item.at <= this.t) {
        this.inflight.splice(i, 1);
        this.engine.challenge(item.message);
        if (this.attachOnChallenge) {
          this.attachOnChallenge = false;
          this.engine.attach(this.socket, this.initialViewers);
        }
      } else {
        i += 1;
      }
    }
    if (readsFirst) tick();
    const now = this.immediates.splice(0);
    for (const fn of now) fn();
  }

  async step(dt = 10, { readsFirst = false } = {}) {
    // A time daemon's slew (`slewAt`) moves the sharer's wall and monotonic clocks together.
    const slew = this.slewAt ? this.slewAt(this.t) : 0;
    this.t += dt;
    this.wall += dt * (1 + slew);
    if (!this.halted) this.mono += dt * (1 + this.rate + slew);
    if (this.running) {
      // Turns at this instant until the queue is read and the loop is idle.
      let turns = 0;
      do {
        this.#turn({ readsFirst: readsFirst && turns === 0 });
        await this.engine.settled();
        turns += 1;
      } while ((this.queue.length || this.immediates.length) && turns < 1000);
    }
    for (let i = 0; i < this.inflight.length; ) {
      const item = this.inflight[i];
      if (item.to === 'viewer' && item.at <= this.t) {
        this.inflight.splice(i, 1);
        // The relay passes frames only to viewers that are there.
        if (this.watching) await this.viewer.receive(item.message, () => this.V());
      } else {
        i += 1;
      }
    }
    if (this.watching && this.viewer.challengeDue(this.V())) {
      this.#nonces += 1;
      const nonce = Uint8Array.from({ length: 16 }, (_, i) => (this.#nonces * 37 + i * 11) & 0xff);
      this.relay('sharer', this.viewer.challenge(this.V(), nonce));
    }
  }

  /** Runs to real time `until`, checking the rule for `inputs` after every step. */
  async run(until, { inputs = [1], dt = 10, each } = {}) {
    while (this.t < until) {
      await step(this, dt);
      if (each) each(this);
      this.check(inputs);
    }
  }

  check(inputs) {
    for (const input of inputs) {
      const shown = this.viewer.state(input, this.V());
      if (shown.kind !== 'lit' && shown.kind !== 'clear') continue;
      const justified = this.truth.some((c) => c.input === input && c.lamps === shown.lamps && c.t <= this.t && this.t - c.t < FRESHNESS_MS);
      assert.ok(justified, `t ${this.t} ms: input ${input} shown ${JSON.stringify(shown)} without a confirmation under 3 s old`);
    }
  }

  shows(input) {
    return this.viewer.state(input, this.V());
  }

  /** The machine sleeps: the monotonic clock stops, the wall clock runs, nothing of the sharer runs. */
  async halt(ms, step = 1000) {
    this.running = false;
    this.halted = true;
    for (let spent = 0; spent < ms; spent += step) await this.step(Math.min(step, ms - spent));
    this.halted = false;
    this.running = true;
  }

  /** The event loop stops (SIGSTOP, swap): both clocks run, nothing of the sharer runs. */
  async stall(ms, { during } = {}) {
    this.running = false;
    for (let spent = 0; spent < ms; spent += 10) {
      if (during) during(this, spent);
      await this.step(10);
    }
    this.running = true;
  }

  epochOf(frame) {
    return toHex(decodeHeader(frame.bytes).epoch);
  }

  async plaintext(frame) {
    const header = decodeHeader(frame.bytes);
    const key = await frameKey(ROOM_SECRET, ROOM_ID, header.epoch);
    const bytes = await open(key, ROOM_ID, frame.bytes);
    return header.type === TYPE_NAMES ? decodeNames(bytes) : decodeState(bytes);
  }
}

const step = (world, dt) => world.step(dt);

/** A sender that repeats `lamps` on `input` every `every` ms over [from, to). */
function repeating(world, { input = 1, lamps = LAMP_RED, every = 200, from = 0, to = Infinity }) {
  let next = from;
  return () => {
    while (world.t >= next && next < to) {
      world.send(input, lamps);
      next += every;
    }
  };
}

describe('the sharer keeps the delay guard', () => {
  test('join: no colour before a challenge is answered; then RED until three seconds after the source confirmed it', async () => {
    const w = new World();
    await w.start();
    const sender = repeating(w, { to: 2000 });
    let lit = false;
    await w.run(8000, { each: () => { sender(); if (w.shows(1).kind === 'lit') lit = true; } });
    assert.ok(lit, 'never showed RED, so it proved nothing');
    assert.deepEqual(w.shows(1), { kind: 'noLink', lamps: 0, reason: 'stale' });
  });

  test('each input is confirmed on its own; an input never heard is no data', async () => {
    const w = new World();
    await w.start();
    const one = repeating(w, { input: 1, lamps: LAMP_RED, to: 6000 });
    const two = repeating(w, { input: 2, lamps: LAMP_GREEN | LAMP_YELLOW, to: 1000 });
    await w.run(4100, { inputs: [1, 2, 3], each: () => { one(); two(); } });
    assert.equal(w.shows(1).kind, 'lit');
    assert.equal(w.shows(2).reason, 'stale');
    assert.equal(w.shows(3).reason, 'noData');
    // A dark display is listed as clear, not left out.
    w.send(4, 0);
    await w.run(4400, { inputs: [1, 4] });
    assert.deepEqual(w.shows(4), { kind: 'clear', lamps: 0 });
  });

  test('a quiet source is sent with rising ages, never as fresh: the colour ends three seconds after its confirmation', async () => {
    const w = new World({ down: 900 });
    await w.start();
    await w.run(1000);
    w.send(1, LAMP_RED);
    let lastLit = null;
    await w.run(9000, { each: () => { if (w.shows(1).kind === 'lit') lastLit = w.t; } });
    assert.ok(lastLit !== null && lastLit > 1900 && lastLit < 4000, `last RED at ${lastLit} ms`);
    // Heartbeats went on, with the same confirmation.
    const ages = [];
    for (const frame of w.frames) {
      const body = await w.plaintext(frame);
      if (body.entries?.length) ages.push(body.entries[0].ageMs);
    }
    assert.ok(ages.length >= 7, `${ages.length} frames`);
    for (let i = 1; i < ages.length; i += 1) assert.ok(ages[i] > ages[i - 1], `ages ${ages.join(', ')}`);
    assert.ok(ages[0] >= AGE_PAD_MS, 'every age carries the pad');
  });

  test('stop sends one link-down frame for the whole table: no entries, age 0; viewers show NO LINK, link down', async () => {
    const w = new World();
    await w.start();
    const sender = repeating(w, {});
    await w.run(1500, { each: sender });
    assert.equal(w.shows(1).kind, 'lit');
    assert.equal(await w.engine.stop(), true);
    const last = w.frames.at(-1);
    const body = await w.plaintext(last);
    assert.equal(body.link, false);
    assert.equal(body.perInput, false, 'whole-table: a per-input frame with no entries reads as no data, not link down');
    assert.deepEqual(body.entries, []);
    assert.equal(body.tableAgeMs, 0);
    w.running = false;
    await w.run(1700);
    assert.deepEqual(w.shows(1), { kind: 'noLink', lamps: 0, reason: 'linkDown' });
  });

  test('before the first packet: link down, no entries, an age that means never', async () => {
    const w = new World();
    await w.start();
    await w.run(400);
    const body = await w.plaintext(w.frames[0]);
    assert.deepEqual([body.link, body.perInput, body.tableAgeMs, body.entries.length], [false, false, 0xffff, 0]);
    assert.notEqual(w.shows(1).kind, 'lit');
  });

  test('a reconnect keeps the session: same epoch, rising sequence, taken without a new challenge', async () => {
    const w = new World();
    await w.start();
    const sender = repeating(w, {});
    await w.run(1500, { each: sender });
    const before = w.frames.at(-1);
    w.engine.detach(w.socket);
    w.socket = { send: async (bytes) => { w.frames.push({ t: w.t, bytes }); w.relay('viewer', bytes); } };
    w.engine.attach(w.socket, 1);
    await w.engine.settled();
    const after = w.frames.at(-1);
    assert.equal(w.epochOf(after), w.epochOf(before));
    assert.ok(decodeHeader(after.bytes).sequence > decodeHeader(before.bytes).sequence);
    const verdict = await w.viewer.receive(after.bytes, () => w.V());
    assert.equal(verdict.reason, 'state');
  });

  test('a restarted sharer is a new session: believed only once it answers a challenge; the old colour ages out meanwhile', async () => {
    const w = new World();
    await w.start();
    const sender = repeating(w, { to: 1000 });
    await w.run(1500, { each: sender });
    const oldEpoch = w.epochOf(w.frames.at(-1));
    // A new process on the same code: a new engine, a new epoch.
    w.engine = new Engine({
      clock: new SharerClock({ monotonic: () => w.mono, wall: () => w.wall }),
      source: (w.source = new TslSource({ mapping: new Mapping() })),
      random: (n) => Uint8Array.from({ length: n }, () => Math.floor(w.rnd() * 256)),
      setImmediate: (fn) => w.immediates.push(fn),
      timers: { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0 },
    });
    await w.engine.useCode(CODE);
    w.engine.attach(w.socket, 1);
    const restarted = repeating(w, { input: 4, from: 1500 });
    const verdicts = [];
    const receive = w.viewer.receive.bind(w.viewer);
    w.viewer.receive = async (m, c) => { const v = await receive(m, c); verdicts.push(v.reason); return v; };
    await w.run(6000, { inputs: [1, 4], each: restarted });
    assert.notEqual(w.epochOf(w.frames.at(-1)), oldEpoch);
    assert.ok(verdicts.includes('unanchored'), 'frames of the new session were refused until a challenge was answered');
    assert.equal(w.shows(4).kind, 'lit');
    assert.equal(w.shows(1).kind, 'noLink');
  });

  test('a source that goes quiet while nobody watches costs nothing; a viewer arriving gets a frame at once', async () => {
    const w = new World({ viewers: 0, watching: false, silenceMs: 40_000 });
    await w.start();
    const sender = repeating(w, { every: 500 });
    await w.run(60_000, { each: sender, dt: 50 });
    assert.equal(w.frames.length, 0, 'no frame while the relay reports no viewer and no challenge came');
    // A viewer arrives: the relay reports it before its challenge.
    w.watching = true;
    w.engine.setViewers(1);
    await w.engine.settled();
    assert.equal(w.frames.length, 1, 'a frame at once on the viewers message');
    await w.run(64_000, { each: sender, dt: 50 });
    assert.equal(w.shows(1).kind, 'lit');
    // The viewer leaves: frames go on until no challenge has come for the silence.
    w.watching = false;
    w.engine.setViewers(0);
    const count = w.frames.length;
    await w.run(70_000, { each: sender, dt: 50 });
    assert.ok(w.frames.length > count, 'a recent challenge keeps frames going');
    const lastChallenge = w.engine.lastChallengeAt;
    await w.run(130_000, { each: sender, dt: 50 });
    const late = w.frames.filter((f) => f.t > 130_000 - 15_000);
    assert.equal(late.length, 0, `frames after the silence began (last challenge at monotonic ${lastChallenge})`);
  });
});

describe('the sharer on a host whose clocks halt, stall or slew', () => {
  async function sleepScenario({ haltMs, readsFirst }) {
    const w = new World();
    await w.start();
    const sender = repeating(w, { to: 10_000 });
    await w.run(10_000, { each: sender });
    assert.equal(w.shows(1).kind, 'lit');
    const before = w.frames.at(-1);
    // A packet already in the receive queue when the machine went to sleep.
    w.send(1, LAMP_RED);
    await w.halt(haltMs);
    // The relay saw the socket go and come back: viewers challenge at once.
    w.viewer.publisherPresence(false);
    w.viewer.publisherPresence(true);
    await w.step(10, { readsFirst });
    await w.run(w.t + 6000);
    return { w, before };
  }

  test('a halt of an hour: the hour-old RED is never shown after the wake, and a new session begins', async () => {
    const { w, before } = await sleepScenario({ haltMs: 3_600_000, readsFirst: false });
    assert.equal(w.engine.counts.halts, 1);
    assert.notEqual(w.epochOf(w.frames.at(-1)), w.epochOf(before), 'a new epoch after the halt');
    assert.equal(w.shows(1).kind, 'noLink');
  });

  test('a halt under one second is found too', async () => {
    const { w } = await sleepScenario({ haltMs: 500, readsFirst: false });
    assert.equal(w.engine.counts.halts, 1);
    assert.ok(w.events.some((e) => e.type === 'halt' && e.lostMs >= 490));
  });

  test('a halt found by a packet read before the first tick after the wake: the packet is dropped, not stamped fresh', async () => {
    const { w } = await sleepScenario({ haltMs: 60_000, readsFirst: true });
    assert.equal(w.engine.counts.halts, 1);
    assert.ok(w.engine.counts.dropped >= 1, 'the queued packet was dropped');
    assert.equal(w.shows(1).kind, 'noLink');
  });

  test('a forward step of the wall clock, where it is the reference, is handled as a halt: NO LINK, then a new session', async () => {
    const w = new World();
    await w.start();
    const sender = repeating(w, {});
    await w.run(10_000, { each: sender });
    const before = w.frames.at(-1);
    w.wall += 1000;
    let grey = false;
    await w.run(16_000, { each: () => { sender(); if (w.shows(1).kind === 'noLink') grey = true; } });
    assert.equal(w.engine.counts.halts, 1);
    const halt = w.events.find((e) => e.type === 'halt');
    assert.ok(halt.lostMs >= 990 && halt.lostMs <= 1010 && halt.reference === 'wall', JSON.stringify(halt));
    assert.notEqual(w.epochOf(w.frames.at(-1)), w.epochOf(before));
    assert.ok(grey, 'the old session was never left');
    assert.equal(w.shows(1).kind, 'lit', 'the new session is believed once it answers a challenge');
  });

  test('a backward step of the wall clock is no halt', async () => {
    const w = new World();
    await w.start();
    const sender = repeating(w, {});
    await w.run(5_000, { each: sender });
    w.wall -= 5000;
    await w.run(8_000, { each: sender });
    assert.equal(w.engine.counts.halts, 0);
    assert.equal(w.shows(1).kind, 'lit');
  });

  test('without the halt check the same sleep shows a stale RED: the scenario has teeth', async () => {
    const w = new World();
    await w.start();
    const sender = repeating(w, { to: 10_000 });
    await w.run(10_000, { each: sender });
    // The wall clock sleeps with the monotonic one: nothing to compare.
    w.running = false;
    for (let spent = 0; spent < 60_000; spent += 1000) {
      w.t += 1000;
      await w.step(0);
    }
    w.running = true;
    w.viewer.publisherPresence(false);
    w.viewer.publisherPresence(true);
    await assert.rejects(w.run(w.t + 6000), /without a confirmation under 3 s old/);
  });

  test('an event-loop stall: packets that waited in the queue are dropped until a turn finds it empty', async () => {
    const w = new World();
    await w.start();
    const sender = repeating(w, { to: 5000 });
    await w.run(5000, { each: sender });
    // The loop stops for two seconds; the sender says RED once, early in it.
    await w.stall(2000, { during: (world, spent) => { if (spent === 100) world.send(1, LAMP_RED); } });
    await w.step(10, { readsFirst: true });
    assert.equal(w.engine.counts.stalls, 1);
    assert.ok(w.engine.counts.dropped >= 1);
    assert.equal(w.engine.suspect, false, 'the queue was found empty, so packets are taken again');
    await w.run(w.t + 4000);
    // A packet after the drain is taken as usual.
    w.send(1, LAMP_GREEN);
    await w.run(w.t + 300);
    assert.deepEqual(w.shows(1), { kind: 'lit', lamps: LAMP_GREEN });
  });

  test(`a stall shorter than ${STALL_MS} ms is not one`, async () => {
    const w = new World();
    await w.start();
    const sender = repeating(w, {});
    await w.run(2000, { each: sender });
    await w.stall(STALL_MS - 60);
    await w.run(3000, { each: sender });
    assert.equal(w.engine.counts.stalls, 0);
    assert.equal(w.shows(1).kind, 'lit');
  });

  test(`a stall under ${STALL_MS} ms that holds the source's last RED never shows it for three seconds or more`, async (t) => {
    // The last RED leaves the sender 5 ms into a stall too short to be
    // counted, and waits in the receive queue until the loop runs again.
    // Read then, it must not be stamped with the instant it was read.
    let undetected = 0;
    let longest = 0;
    let shortest = Infinity;
    for (const stallMs of [0, 100, 150, 200, 240]) {
      for (const phase of [0, 10, 20, 30, 40]) {
        const w = new World();
        await w.start();
        await w.run(2000 + phase, { each: repeating(w, { to: 2000 }) });
        let sentAt;
        if (stallMs === 0) {
          w.send(1, LAMP_RED);
          sentAt = w.t;
        } else {
          w.running = false;
          for (let spent = 0; spent < stallMs; spent += 5) {
            if (spent === 5) {
              w.send(1, LAMP_RED);
              sentAt = w.t;
            }
            await w.step(5);
          }
          w.running = true;
        }
        let lastLit = null;
        while (w.t < sentAt + 5000) {
          await w.step(5);
          w.check([1]);
          if (w.shows(1).kind === 'lit') lastLit = w.t;
        }
        if (w.engine.counts.stalls > 0) continue;
        if (stallMs >= 150) undetected += 1;
        longest = Math.max(longest, lastLit - sentAt);
        shortest = Math.min(shortest, lastLit - sentAt);
      }
    }
    assert.ok(undetected >= 10, `${undetected} stalls of 150 ms or more went uncounted; the case proves nothing`);
    assert.ok(longest < FRESHNESS_MS, `RED shown ${longest} ms after the datagram`);
    // A stamp that never moves on would pass the bound by showing nothing.
    assert.ok(shortest > FRESHNESS_MS - 400, `RED ended only ${shortest} ms after the datagram`);
    t.diagnostic(`${undetected} uncounted stalls of 150 ms or more; RED ended ${shortest} to ${longest} ms after the datagram`);
  });

  /**
   * A machine that wakes from 30 s asleep with its clocks `behindMs` short
   * (the RTC counts whole seconds), which a time daemon then slews away at
   * `ppm` (chrony's default limit is 83 333 ppm). Both clocks run fast
   * together, so the halt check cannot see the slew, and the viewer anchors
   * the new session during it. The source confirms RED to 60 s, then stops.
   */
  async function wakeSlew({ behindMs, ppm = 83_333, down, settleMs }) {
    const w = new World({ down, ...(settleMs === undefined ? {} : { settleMs }) });
    await w.start();
    const sender = repeating(w, { to: 60_000 });
    await w.run(10_000, { each: sender });
    await w.halt(30_000);
    w.wall -= behindMs;
    const from = w.t;
    const until = from + behindMs / (ppm / 1e6);
    w.slewAt = (t) => (t >= from && t < until ? ppm / 1e6 : 0);
    w.viewer.publisherPresence(false);
    w.viewer.publisherPresence(true);
    let lit = 0;
    await w.run(130_000, { each: () => { sender(); if (w.shows(1).kind === 'lit') lit += 1; } });
    return { w, lit };
  }

  test('a slew after a wake is covered by the settling pad: RED never past three seconds', async () => {
    const { w, lit } = await wakeSlew({ behindMs: 800, down: 900 });
    assert.equal(w.engine.counts.halts, 1);
    assert.ok(lit > 100, `RED shown at ${lit} instants only, so it proved nothing`);
  });

  test('without the settling pad the same slew shows RED past three seconds: the scenario has teeth', async () => {
    await assert.rejects(wakeSlew({ behindMs: 800, down: 900, settleMs: 0 }), /without a confirmation under 3 s old/);
  });

  test('the settling pad is carried for its period after a halt, and then dropped', async () => {
    const w = new World({ settleMs: 5000 });
    await w.start();
    const sender = repeating(w, {});
    await w.run(10_000, { each: sender });
    await w.halt(30_000);
    await w.run(60_000, { each: sender });
    const halt = w.events.find((e) => e.type === 'halt');
    assert.equal(halt.settlePadMs, 1003);
    const ages = [];
    for (const frame of w.frames.filter((f) => f.t > 40_000)) {
      const body = await w.plaintext(frame);
      if (body.entries?.length) ages.push({ t: frame.t, age: body.entries[0].ageMs });
    }
    const early = ages.filter((a) => a.t < 44_000);
    const late = ages.filter((a) => a.t > 50_000);
    assert.ok(early.length && early.every((a) => a.age >= 1003 + AGE_PAD_MS), `ages after the wake ${early.map((a) => a.age).join(', ')}`);
    assert.ok(late.length && late.every((a) => a.age < 600), `ages after the settling period ${late.map((a) => a.age).join(', ')}`);
    assert.equal(w.engine.padAt(w.clock.now()), AGE_PAD_MS);
    assert.equal(w.engine.settleLeftMs(w.clock.now()), 0);
  });

  /** `from`: the sender's phase against the 50 ms tick; 20 puts each packet 10 ms after a tick. */
  async function fastClock(agePadMs, from = 0) {
    // The sharer's clock runs 500 ppm fast (an NTP daemon at the kernel's
    // limit) and the viewer's is exact. The viewer's join challenge reaches
    // the sharer in 1 ms and is answered at once, so nothing hides the error:
    // that anchor stays the viewer's best until it expires at 120 s, and the
    // source goes quiet so that its last frames are placed with it.
    const w = new World({ sharerPpm: 500, up: 1, down: 30, agePadMs });
    await w.start({ attachOnChallenge: true });
    const sender = repeating(w, { from, to: 116_000 });
    await w.run(121_000, { each: sender, dt: 10 });
  }

  test('a sharer clock 500 ppm fast is covered by the age pad', async () => {
    await fastClock(AGE_PAD_MS);
    await fastClock(AGE_PAD_MS, 20);
  });

  test('without the pad the same fast clock shows RED past three seconds: the scenario has teeth', async () => {
    // Packets read just after a tick are stamped with little lag, so the pad is what covers the slew.
    await assert.rejects(fastClock(0, 20), /without a confirmation under 3 s old/);
  });
});

describe('the sharer seals and sends in sequence order', () => {
  test('a seal never starts while another is outstanding, even when they complete out of order', async () => {
    const calls = [];
    let outstanding = 0;
    let most = 0;
    const deferred = [];
    const fake = {
      pendingEchoes: 0,
      wantsNames: false,
      receive: () => false,
      seal(kind, clock) {
        clock();
        calls.push(kind);
        outstanding += 1;
        most = Math.max(most, outstanding);
        return new Promise((resolve) => deferred.push(() => { outstanding -= 1; resolve(new Uint8Array(64).fill(calls.length)); }));
      },
      state(table, clock) { return this.seal('state', clock); },
      names(names, clock) { return this.seal('names', clock); },
    };
    const w = new World({ createPublisher: async () => fake });
    await w.engine.useCode(CODE);
    w.engine.attach(w.socket, 1);
    w.send(1, LAMP_RED, { label: 'CAM 1' });
    for (let i = 0; i < 40; i += 1) {
      // Ticks, packets and challenges while the seal is held back.
      w.t += 120;
      w.mono += 120;
      w.wall += 120;
      w.engine.tick();
      const at = w.engine.read();
      w.engine.packet(packetFor(1, i % 2 ? LAMP_RED : LAMP_GREEN, `CAM ${i}`), '192.0.2.20', at);
      w.engine.challenge(encodeChallenge({ nonce: new Uint8Array(16).fill(i), wantsNames: true }));
      // Release the held seals newest first.
      while (deferred.length) deferred.pop()();
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(most, 1, 'two seals were outstanding at once');
    assert.ok(calls.includes('names') && calls.filter((c) => c === 'state').length > 10);
  });

  /** An engine whose seals are held until released, and whose timers fire on demand. */
  async function held() {
    const calls = [];
    const deferred = [];
    const timeouts = [];
    const fake = {
      pendingEchoes: 0,
      wantsNames: false,
      receive: () => false,
      state(table, clock) {
        clock();
        calls.push(table.link ? 'state' : 'link-down');
        return new Promise((resolve) => deferred.push(() => resolve(new Uint8Array(64))));
      },
    };
    let mono = 1000;
    const engine = new Engine({
      clock: new SharerClock({ monotonic: () => (mono += 1), wall: () => 1e12 + mono }),
      source: new TslSource({ mapping: new Mapping() }),
      random: (n) => new Uint8Array(n),
      setImmediate: () => {},
      timers: { setInterval: () => 0, clearInterval: () => {}, setTimeout: (fn) => timeouts.push(fn) },
      createPublisher: async () => fake,
    });
    await engine.useCode(CODE);
    const sent = [];
    const socket = { send: async (bytes) => sent.push(bytes) };
    engine.attach(socket, 1);
    const at = engine.read();
    engine.packet(packetFor(1, LAMP_RED), '192.0.2.20', at);
    return { engine, calls, deferred, timeouts, sent };
  }

  test('stop waits for the frame in flight, then seals the link-down frame after it', async () => {
    const { engine, calls, deferred, sent } = await held();
    const first = calls.length;
    const stopping = engine.stop();
    deferred.shift()();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, first + 1, 'the link-down frame is sealed only after the frame in flight');
    deferred.shift()();
    assert.equal(await stopping, true);
    assert.equal(sent.length, 2);
  });

  test('stop gives up on a frame still in flight after its bound, and seals nothing behind it', async () => {
    const { engine, calls, timeouts } = await held();
    const before = calls.length;
    const stopping = engine.stop();
    await new Promise((resolve) => setImmediate(resolve));
    for (const fire of timeouts.splice(0)) fire();
    assert.equal(await stopping, false);
    assert.equal(calls.length, before, 'no seal while another was outstanding');
  });

  test('with the real Publisher, sent frames carry strictly rising sequence numbers', async () => {
    const w = new World();
    await w.start();
    for (let i = 0; i < 300; i += 1) {
      w.send(1 + (i % 7), i % 4, { label: `CAM ${i % 13}` });
      w.engine.challenge(encodeChallenge({ nonce: new Uint8Array(16).fill(i & 0xff), wantsNames: i % 3 === 0 }));
      await w.step(110);
    }
    const sequences = w.frames.map((f) => decodeHeader(f.bytes).sequence);
    for (let i = 1; i < sequences.length; i += 1) assert.equal(sequences[i], sequences[i - 1] + 1, `frame ${i}`);
    assert.ok(w.frames.some((f) => decodeHeader(f.bytes).type === TYPE_NAMES));
  });

  test('eighty displays with the longest labels seal within the relay limit and reach the viewer', async () => {
    const w = new World();
    await w.start();
    for (let input = 1; input <= 80; input += 1) w.send(input, LAMP_RED, { label: `${'\u{20BB7}'.repeat(40)}${input}` });
    w.engine.challenge(encodeChallenge({ nonce: new Uint8Array(16).fill(9), wantsNames: true }));
    await w.run(w.t + 600, { inputs: [1, 80] });
    const names = w.frames.filter((f) => decodeHeader(f.bytes).type === TYPE_NAMES);
    assert.ok(names.length >= 1);
    for (const f of w.frames) assert.ok(f.bytes.length <= MAX_FRAME_BYTES);
    assert.equal(w.viewer.name(80).short, '\u{20BB7}'.repeat(8));
  });
});

describe('the sharer against a network that does everything it can', () => {
  /**
   * Delays (now and then for many seconds), loss, duplication and replay
   * between sharer and viewer; a source that confirms often, with silences;
   * a sharer clock up to 400 ppm off and a viewer's up to 100 ppm; event-loop
   * stalls and clock halts. Whenever the viewer claims to know a state, the
   * source must really have confirmed exactly that within the last three
   * real seconds.
   */
  async function adversarial(seed, seconds) {
    const rnd = seeded(seed * 7919);
    const delay = () => (rnd() < 0.05 ? 1000 + rnd() * 15_000 : 15 + rnd() * rnd() * 500);
    const w = new World({ seed, sharerPpm: (rnd() * 2 - 1) * 400, viewerPpm: (rnd() * 2 - 1) * 100, up: delay, down: delay });
    const relay = w.relay.bind(w);
    const recorded = [];
    w.relay = (to, message) => {
      if (rnd() < 0.03) return;
      relay(to, message);
      if (rnd() < 0.03) relay(to, message);
      if (to === 'viewer' && rnd() < 0.01) recorded.push(message);
    };
    await w.start();
    let lamps = LAMP_RED;
    let known = 0;
    let lit = 0;
    for (let t = 0; t < seconds * 1000; t += 10) {
      if (rnd() < 0.004) lamps = Math.floor(rnd() * 8);
      if (rnd() < 0.05 && Math.floor(t / 7000) % 9 !== 4) w.send(1, lamps);
      if (rnd() < 0.0004) await w.stall(300 + rnd() * 2000);
      if (rnd() < 0.0002) await w.halt(200 + rnd() * 30_000);
      if (recorded.length && rnd() < 0.002) w.inflight.push({ at: w.t, to: 'viewer', message: recorded[Math.floor(rnd() * recorded.length)] });
      await w.step(10);
      w.check([1]);
      const shown = w.shows(1);
      if (shown.kind === 'lit' || shown.kind === 'clear') known += 1;
      if (shown.kind === 'lit' && shown.lamps & LAMP_RED) lit += 1;
    }
    return { known: known / (seconds * 100), lit, halts: w.engine.counts.halts, stalls: w.engine.counts.stalls };
  }

  test('no state is ever shown without a source confirmation under three seconds old', async (t) => {
    let lit = 0;
    let known = 0;
    const seeds = 6;
    for (let seed = 1; seed <= seeds; seed += 1) {
      const result = await adversarial(seed, 150);
      lit += result.lit;
      known += result.known / seeds;
    }
    assert.ok(lit > 0, 'never showed red, so it proved nothing');
    t.diagnostic(`known ${(known * 100).toFixed(1)} % of the time; ${lit} instants of red checked`);
  });
});

describe('the status word follows what the viewers show', () => {
  /** The model as main.js builds it for the screen. */
  function status(w) {
    const now = w.clock.now();
    return describeStatus({
      relay: { state: 'accepted' }, shown: true, prompt: null, viewers: 1, paused: false, challengeAgeMs: 0,
      source: { heard: w.source.heardAt !== null, ...w.source.stats(now, w.engine.padAt(now)) },
    });
  }

  for (const [kind, flags] of [['header-only', 0], ['screen-control', 0x02]]) {
    test(`a sender that goes on with ${kind} packets only: SOURCE STALE once every viewer is grey`, async () => {
      const w = new World();
      await w.start();
      const red = repeating(w, { to: 2000 });
      await w.run(2000, { inputs: [1], each: red });
      assert.equal(status(w).state, 'SHARING');
      let next = 2000;
      await w.run(6000, {
        each: () => {
          while (w.t >= next) {
            w.queue.push({ bytes: Uint8Array.from([4, 0, 0, flags, 0, 0]), address: '192.0.2.20' });
            next += 200;
          }
        },
      });
      assert.equal(w.shows(1).reason, 'stale');
      const described = status(w);
      assert.equal(described.state, 'SOURCE STALE');
      assert.equal(described.log.event, 'stale');
      // The age the viewers compute: the packet's own, and the 50 ms standing pad.
      assert.match(line(described.parts), /packet age 0\.[0-3] s/);
    });
  }

  test('one fresh input among stale ones is still SHARING', async () => {
    const w = new World();
    await w.start();
    const one = repeating(w, { input: 1, to: 6000 });
    const two = repeating(w, { input: 2, to: 1000 });
    await w.run(5000, { inputs: [1, 2], each: () => { one(); two(); } });
    assert.equal(status(w).state, 'SHARING');
  });

  test('after a halt, while ages carry the settling pad, an input leaves the RED list when the viewer goes grey', async () => {
    const w = new World();
    await w.start();
    const before = repeating(w, { to: 10_000 });
    await w.run(10_000, { each: before });
    await w.halt(5000);
    w.viewer.publisherPresence(false);
    w.viewer.publisherPresence(true);
    const after = w.t;
    const sparse = repeating(w, { from: after, every: 2500 });
    let padded = 0;
    let unpadded = 0;
    let lit = 0;
    let grey = 0;
    let sends = w.truth.length;
    let litSinceSend = false;
    await w.run(after + 20_000, {
      each: () => {
        sparse();
        if (w.truth.length !== sends) {
          sends = w.truth.length;
          litSinceSend = false;
        }
        const now = w.clock.now();
        const shows = w.shows(1).kind === 'lit';
        litSinceSend ||= shows;
        // The end of each lit period. Its start is not compared: a repeat of
        // the same lamps is not a change, so the viewer is told at the next
        // one-second heartbeat, as by the app.
        if (!litSinceSend) return;
        if (shows) lit += 1;
        else grey += 1;
        if (!shows && w.source.stats(now, w.engine.padAt(now)).red.includes(1)) padded += 1;
        if (!shows && w.source.stats(now).red.includes(1)) unpadded += 1;
      },
    });
    assert.ok(w.events.some((e) => e.type === 'halt' && e.settlePadMs >= 1000));
    assert.ok(lit > 0 && grey > 0, `lit ${lit}, grey ${grey}`);
    // Eight lit periods. The reference viewer's delay bound ends each up to about 100 ms early.
    assert.ok(padded <= 8 * 12, `listed under RED while grey for ${padded} steps of 10 ms`);
    assert.ok(unpadded >= 5 * padded && unpadded >= 300, `without the pad, listed under RED while grey for only ${unpadded} steps: the test has no teeth`);
    const now = w.clock.now();
    assert.ok(w.engine.settleLeftMs(now) > 200_000);
    const described = describeStatus({
      relay: { state: 'accepted' }, shown: true, prompt: null, viewers: 1, paused: false, challengeAgeMs: 0,
      source: { heard: true, ...w.source.stats(now, w.engine.padAt(now)), padMs: w.engine.padAt(now), settleLeftMs: w.engine.settleLeftMs(now) },
    });
    assert.match(line(described.parts), /ages \+1\.\d s, 2\d\d s left/);
    assert.ok(described.log.fields.settle_pad_ms >= 1000);
  });
});
