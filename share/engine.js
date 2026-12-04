// The publishing core: what the source last said, sealed and sent to the
// relay on the app's schedule (specification §4), with the safety rule kept
// on a host that can stop, stall or slew where the app's clock cannot.
//
// The rule: a viewer never shows a colour the source did not confirm within
// three seconds. The sharer keeps it by carrying each display's confirmation
// instant unchanged into every frame; a heartbeat, a send or a reconnect never
// rewrites it, so a quiet source ages out at the viewers by itself. On top of
// the app's design, for a general-purpose host:
//
// - Every age carries AGE_PAD_MS. Linux disciplines CLOCK_MONOTONIC (up to
//   500 ppm from an NTP daemon), beyond the 200 ppm a viewer charges for two
//   free-running clocks; over an anchor's 120 s life 500 ppm against a viewer
//   within 100 ppm leaves 48 ms uncharged. A larger age is a conforming age.
// - A halt of the monotonic clock (clock.js) discards the table and starts a
//   new publishing session, a new random epoch, before anything is stamped
//   or sealed with the halted clock.
// - After a halt every age carries a settling pad as well, for SETTLE_MS. A
//   machine wakes with its clocks up to a second short (the RTC counts whole
//   seconds), and a time daemon then slews both clocks fast together (chrony
//   up to 83 333 ppm), which no comparison of the two can see. Viewers anchor
//   the new session during that slew, and an anchor lives 120 s, so every
//   confirmation they place in that time can be too recent by the slew. The
//   pad covers a correction of up to SETTLE_PAD_MS, plus 100 ppm of the time
//   asleep for the RTC's rate, completed within 120 s of the wake.
// - A packet is stamped with the last instant the receive queues were known
//   empty, never with the instant it is read: a packet that waited in the
//   queue while the loop did not run (a stall of any length) is then placed
//   too old, never too recent. In ordinary running this costs at most one
//   tick of age.
// - A stall of the event loop longer than STALL_MS also discards the table,
//   and every read is dropped until a turn of the loop finds the queue empty.
//   Every TCP connection is ended with the table: what a TCP sender held
//   back behind the closed receive window would otherwise arrive after that
//   turn and be read as fresh.
// - Seals and sends run one at a time, strictly in sequence order. Node's
//   AES-GCM can complete out of call order, and a viewer drops any frame whose
//   sequence is below one it has taken.

import { MAX_FRAME_BYTES } from '../protocol/constants.js';
import { Publisher } from '../protocol/guard.js';
import { ClockHalt } from './clock.js';
import { isDue, namesDue, nextRevision, visible } from './schedule.js';

export const SOURCE_KIND_TSL = 1;
export const AGE_PAD_MS = 50;
export const STALL_MS = 250;
export const TICK_MS = 50;
export const SETTLE_PAD_MS = 1000;
export const SETTLE_PAD_MAX_MS = 2000;
/** An anchor's 120 s life after a slew of up to 120 s. */
export const SETTLE_MS = 240_000;
/** With no viewer reported and no challenge for this long, no frame is sent. */
export const SILENCE_MS = 40_000;
/** How long a stop waits for the frame in flight, and then for the link-down frame. */
export const STOP_WAIT_MS = 1000;

export class Engine {
  #clock;
  #source;
  #random;
  #immediate;
  #timers;
  #onEvent;
  #code = null;
  #publisher = null;
  #ready = Promise.resolve();
  #generation = 0;
  #sealing;
  #socket = null;
  #viewers = null;
  #lastSent = null;
  #shown = null;
  #namesSent = null;
  #challengedAt = null;
  #lastChallengeAt = null;
  #names = [];
  #namesKey = '[]';
  #namesRevision = 0;
  #busy = false;
  #job = null;
  #lastAliveMs = null;
  #suspect = false;
  #droppedBefore = 0;
  #reads = 0;
  #quietAt;
  #window = false;
  #reopen = false;
  #interval = null;
  #stopping = false;
  #silenceMs;
  #agePadMs;
  #settleMs;
  #settle = null;
  #createPublisher;
  #onDiscard = () => {};
  /** Counters for the screen and the log. */
  counts = { frames: 0, dropped: 0, halts: 0, stalls: 0 };

  /**
   * `silenceMs`, `agePadMs`, `settleMs` and `createPublisher` are for the
   * tests; the sharer uses the defaults.
   */
  constructor({
    clock, source, random, setImmediate: immediate = setImmediate, timers = { setInterval, clearInterval, setTimeout },
    onEvent = () => {}, silenceMs = SILENCE_MS, agePadMs = AGE_PAD_MS, settleMs = SETTLE_MS, createPublisher = (options) => Publisher.create(options),
  }) {
    this.#clock = clock;
    this.#source = source;
    this.#random = random;
    this.#immediate = immediate;
    this.#timers = timers;
    this.#onEvent = onEvent;
    this.#silenceMs = silenceMs;
    this.#agePadMs = agePadMs;
    this.#settleMs = settleMs;
    this.#createPublisher = createPublisher;
    this.#sealing = clock.sealing();
    clock.onHalt = (lostMs) => this.#halted(lostMs);
    // The sockets are bound after the engine is made: nothing can have arrived before now.
    this.#quietAt = clock.now();
  }

  /** Resolves when no session is being made and no frame is in flight. */
  async settled() {
    for (;;) {
      const ready = this.#ready;
      const job = this.#job;
      await ready.catch(() => {});
      if (job) await job;
      if (ready === this.#ready && this.#job === null) return;
    }
  }

  /** Shares `code` (`{roomSecret, roomId}`): a new publishing session, a new epoch. */
  useCode(code) {
    this.#code = code;
    this.#install();
    return this.#ready;
  }

  /** Resolves once the current publishing session can seal. */
  get ready() {
    return this.#ready;
  }

  get publisher() {
    return this.#publisher;
  }

  /** Called whenever the table is discarded, in the same synchronous step: the listeners end every TCP connection. */
  set onDiscard(handler) {
    this.#onDiscard = handler;
  }

  startTicks() {
    this.#interval = this.#timers.setInterval(() => this.tick(), TICK_MS);
  }

  stopTicks() {
    if (this.#interval !== null) this.#timers.clearInterval(this.#interval);
    this.#interval = null;
  }

  // ── The relay's side ─────────────────────────────────────────────────

  /** The relay accepted `socket` (`send(bytes) → Promise`) and reports `viewers`. */
  attach(socket, viewers) {
    this.#socket = socket;
    this.#viewers = viewers;
    // Each socket starts afresh: a state frame at once, then the names.
    this.#lastSent = null;
    this.#shown = null;
    this.#namesSent = null;
    this.#challengedAt = null;
    this.pump();
  }

  detach(socket) {
    if (this.#socket !== socket) return;
    this.#socket = null;
    this.#viewers = null;
  }

  setViewers(count) {
    this.#viewers = count;
    this.pump();
  }

  /** A binary message from the relay: a viewer's challenge, or nothing. */
  challenge(bytes) {
    const publisher = this.#publisher;
    if (!publisher || !publisher.receive(bytes)) return;
    const now = this.#clock.now();
    if (this.#publisher !== publisher) return;
    this.#lastChallengeAt = now;
    if (this.#challengedAt === null) this.#challengedAt = now;
    this.pump();
  }

  get viewers() {
    return this.#viewers;
  }

  get lastChallengeAt() {
    return this.#lastChallengeAt;
  }

  /** True while frames are withheld: no viewer reported, no challenge for SILENCE_MS. */
  silent(now) {
    return this.#viewers === 0 && (this.#lastChallengeAt === null || now - this.#lastChallengeAt >= this.#silenceMs);
  }

  // ── The source's side ────────────────────────────────────────────────

  /**
   * Called for every read from a source socket, and for every TCP connection
   * accepted, before any bytes are used. Returns an instant no later than the
   * arrival of the packets it holds (the last instant the receive queues were
   * known empty), or null when they must be dropped.
   */
  read() {
    const now = this.#clock.now();
    this.#reads += 1;
    this.#alive(now);
    // A window cannot be opened here, inside the poll phase: the rest of the
    // queue may be read only in the next turn. The check phase opens one.
    this.#reopenSoon();
    if (this.#suspect) {
      this.counts.dropped += 1;
      return null;
    }
    return this.#quietAt;
  }

  /** One packet from `address`, received at `at` (from read()). */
  packet(bytes, address, at) {
    const result = this.#source.packet(bytes, address, at);
    if (result.accepted && result.sender) this.#onEvent({ type: 'sender', address, senders: this.#source.senders(at) });
    if (!result.accepted) this.#onEvent({ type: 'refused', address, reason: result.reason, first: result.first, count: result.count });
    if (result.accepted) this.pump();
    return result;
  }

  /** A sender refused before any of its bytes were read: a TCP connection outside --from. */
  refuse(address, reason) {
    const result = this.#source.refuse(address, reason);
    this.#onEvent({ type: 'refused', address, reason, first: result.first, count: result.count });
  }

  tick() {
    this.#alive(this.#clock.now());
    this.#openWindow();
    this.pump();
  }

  /**
   * The loop is running at `now`. The tick runs every TICK_MS, so a gap
   * longer than STALL_MS since the last tick or read means the loop stopped
   * (SIGSTOP, swap, a paused machine) while packets may have queued. The
   * first callback after the stall, a read or the tick, finds it.
   */
  #alive(now) {
    if (this.#lastAliveMs !== null && now - this.#lastAliveMs > STALL_MS) this.#stalled(now - this.#lastAliveMs);
    if (this.#lastAliveMs === null || now > this.#lastAliveMs) this.#lastAliveMs = now;
  }

  // ── Sending ──────────────────────────────────────────────────────────

  /**
   * Sends a frame if one is due. Every path that seals passes here: the
   * clock is read (a halt found now discards the table first), the table is
   * built, and Publisher.state() reads the clock again, all in one
   * synchronous step.
   */
  pump() {
    if (this.#busy || this.#stopping || !this.#socket || !this.#publisher) return;
    const now = this.#clock.now();
    const publisher = this.#publisher;
    const socket = this.#socket;
    if (!publisher || !socket || this.silent(now)) return;
    const table = this.table(now);
    const shown = visible(table);
    if (!isDue({ now, lastSent: this.#lastSent, changed: shown !== this.#shown, challengedAt: this.#challengedAt })) return;
    this.#busy = true;
    this.#job = this.#send(socket, publisher, table, shown, now)
      .catch((error) => this.#onEvent({ type: 'fatal', error }))
      .finally(() => {
        this.#busy = false;
        this.#job = null;
      });
  }

  /** The table as published at `now`: what the reference Publisher.state() takes. */
  table(now = this.#clock.now()) {
    const padMs = this.#padAt(now);
    const heardAt = this.#source.heardAt;
    if (heardAt === null) {
      // Nothing heard since the start, or since a discard: link down, no
      // entries, and a table age that means never.
      return { link: false, perInput: false, sourceKind: SOURCE_KIND_TSL, confirmedAtMs: null, entries: [], names: [] };
    }
    return {
      link: true,
      perInput: true,
      sourceKind: SOURCE_KIND_TSL,
      confirmedAtMs: heardAt - padMs,
      entries: this.#source.inputs().map(({ input, lamps, confirmedAt }) => ({ input, lamps, confirmedAtMs: confirmedAt - padMs })),
      names: this.#source.names(),
    };
  }

  /**
   * The pad added to every age at `now`: the standing pad, and the settling
   * pad while it runs. Its period starts at the first table built after the
   * halt, since the halt handler runs inside a clock read.
   */
  #padAt(now) {
    const settle = this.#settle;
    if (!settle) return this.#agePadMs;
    if (settle.until === null) settle.until = now + this.#settleMs;
    if (now >= settle.until) {
      this.#settle = null;
      return this.#agePadMs;
    }
    return this.#agePadMs + settle.padMs;
  }

  /**
   * The pad the table carries at `now`, read without starting or ending the
   * settling period (#padAt stays its only writer). The screen judges
   * freshness with it: without it, the sharer reports a lamp lit for up to
   * the pad longer than the viewers show it.
   */
  padAt(now) {
    const settle = this.#settle;
    if (!settle) return this.#agePadMs;
    if (settle.until !== null && now >= settle.until) return this.#agePadMs;
    return this.#agePadMs + settle.padMs;
  }

  /** What is left of the settling period at `now`, in milliseconds; 0 outside it. */
  settleLeftMs(now) {
    const settle = this.#settle;
    if (!settle) return 0;
    return settle.until === null ? this.#settleMs : Math.max(0, settle.until - now);
  }

  async #send(socket, publisher, table, shown, decidedAt) {
    const generation = this.#generation;
    this.#challengedAt = null;
    const namesRevision = this.#revise(table.names);
    const frame = await this.#seal(() => publisher.state({ ...table, namesRevision }, this.#sealing));
    if (!frame || !this.#current(generation, socket) || !(await this.#write(socket, frame))) return;
    this.#lastSent = decidedAt;
    this.#shown = shown;
    // Echoes left over, or challenges that came during the send: re-arm.
    if (publisher.pendingEchoes > 0) this.#challengedAt = this.#clock.now();
    const now = this.#clock.now();
    if (!this.#current(generation, socket)) return;
    if (!namesDue({ now, revision: namesRevision, namesSent: this.#namesSent, wantsNames: publisher.wantsNames })) return;
    const names = await this.#seal(() => publisher.names({ namesRevision, names: this.#names }, this.#sealing));
    if (!names || !this.#current(generation, socket) || !(await this.#write(socket, names))) return;
    this.#namesSent = { revision: namesRevision, at: this.#clock.now() };
  }

  /** Seals; null when a halt was found during the seal, so nothing is sent. */
  async #seal(make) {
    let frame;
    try {
      frame = await make();
    } catch (error) {
      if (error instanceof ClockHalt) return null;
      throw error;
    }
    if (frame.length > MAX_FRAME_BYTES) throw new RangeError(`sealed frame of ${frame.length} bytes exceeds ${MAX_FRAME_BYTES}`);
    return frame;
  }

  async #write(socket, frame) {
    try {
      await socket.send(frame);
    } catch {
      // The link sees the socket end and reconnects.
      return false;
    }
    this.counts.frames += 1;
    return true;
  }

  #current(generation, socket) {
    return generation === this.#generation && socket === this.#socket;
  }

  /** The names revision for `names`, raised when they differ from the last sealed. */
  #revise(names) {
    const key = JSON.stringify(names);
    if (key !== this.#namesKey) {
      this.#names = names;
      this.#namesKey = key;
      this.#namesRevision = nextRevision(this.#namesRevision);
    }
    return this.#namesRevision;
  }

  /**
   * One last frame, link down, no entries, age 0, as the app sends on
   * leaving the foreground: viewers show NO LINK at once. It waits up to
   * STOP_WAIT_MS for the frame in flight, so sealing stays in order; true
   * when the frame went out.
   */
  async stop() {
    this.#stopping = true;
    this.stopTicks();
    if (this.#job) await Promise.race([this.#job, wait(this.#timers, STOP_WAIT_MS)]);
    const socket = this.#socket;
    const publisher = this.#publisher;
    if (!socket || !publisher || this.#busy) return false;
    this.#busy = true;
    try {
      const frame = await this.#seal(() => {
        const at = this.#sealing();
        const table = { link: false, perInput: false, sourceKind: SOURCE_KIND_TSL, confirmedAtMs: at, namesRevision: this.#namesRevision, entries: [] };
        // The stamp is `at`, read after any echo now pending was received.
        return publisher.state(table, () => at);
      });
      if (!frame) return false;
      return await Promise.race([this.#write(socket, frame), wait(this.#timers, STOP_WAIT_MS).then(() => false)]);
    } finally {
      this.#busy = false;
    }
  }

  // ── Halts and stalls ─────────────────────────────────────────────────

  #install() {
    this.#generation += 1;
    const generation = this.#generation;
    const code = this.#code;
    this.#publisher = null;
    this.#names = [];
    this.#namesKey = '[]';
    this.#namesRevision = 0;
    this.#lastSent = null;
    this.#shown = null;
    this.#namesSent = null;
    // The clock is read outside the caller's step: a halt handler may be the caller.
    this.#ready = Promise.resolve().then(async () => {
      const publisher = await this.#createPublisher({
        roomSecret: code.roomSecret, roomId: code.roomId, epoch: this.#random(16), startedMs: this.#clock.now(),
      });
      if (generation !== this.#generation) return;
      this.#publisher = publisher;
      this.pump();
    });
    this.#ready.catch((error) => this.#onEvent({ type: 'fatal', error }));
  }

  #halted(lostMs) {
    this.counts.halts += 1;
    const padMs = Math.min(SETTLE_PAD_MAX_MS, SETTLE_PAD_MS + Math.ceil(lostMs / 10_000));
    // A second halt inside the period keeps the larger pad and starts the period again.
    this.#settle = { padMs: Math.max(padMs, this.#settle?.padMs ?? 0), until: null };
    this.#onEvent({ type: 'halt', lostMs, reference: this.#clock.reference, settlePadMs: this.#settle.padMs });
    this.#discard();
    this.#suspectUntilDrained();
    if (this.#code) this.#install();
  }

  #stalled(gapMs) {
    if (this.#suspect) return;
    this.counts.stalls += 1;
    this.#onEvent({ type: 'stall', gapMs });
    this.#discard();
    this.#suspectUntilDrained();
  }

  #discard() {
    this.#source.discard();
    this.#onDiscard();
  }

  #suspectUntilDrained() {
    if (this.#suspect) return;
    this.#suspect = true;
    this.#droppedBefore = this.counts.dropped;
    this.#reopenSoon();
  }

  /** Opens a window from the check phase of this turn, outside the poll. */
  #reopenSoon() {
    if (this.#window || this.#reopen) return;
    this.#reopen = true;
    this.#immediate(() => {
      this.#reopen = false;
      this.#openWindow();
    });
  }

  /**
   * A window runs from an instant read outside the poll phase (the tick, in
   * the timers phase, or a setImmediate, in the check phase) to the next
   * check phase. A poll lies between the two; if nothing was read or
   * accepted from any source socket by then, the receive queues were empty
   * at that poll, so whatever is read later arrived after the window opened.
   * Its opening instant becomes the stamp of later reads, and the window
   * ends a suspect state. A UDP receive queue is drained by the poll that
   * finds it readable; a TCP sender's own backlog is not, which is why every
   * TCP connection is ended on a discard (`onDiscard`).
   */
  #openWindow() {
    if (this.#window) return;
    this.#window = true;
    const seen = this.#reads;
    const halts = this.counts.halts;
    // A halt found by this read discards the table first; the window is then judged on its own.
    const openedAt = this.#clock.now();
    this.#immediate(() => {
      this.#window = false;
      if (this.#reads !== seen || this.counts.halts !== halts) {
        this.#openWindow();
        return;
      }
      if (openedAt > this.#quietAt) this.#quietAt = openedAt;
      if (this.#suspect) {
        this.#suspect = false;
        this.#onEvent({ type: 'drained', dropped: this.counts.dropped - this.#droppedBefore });
      }
    });
  }

  get suspect() {
    return this.#suspect;
  }
}

function wait(timers, ms) {
  return new Promise((resolve) => (timers.setTimeout ?? setTimeout)(resolve, ms));
}
