// The reference implementation of both ends: how a publisher seals what its
// source last said, and how a viewer decides what it may show. The Swift app
// is written against this and against fixtures/, which this code produced.
// The relay itself uses none of it.
//
// All times are integer milliseconds on the caller's own monotonic clock.
// The two clocks are never compared directly. A viewer learns a lower bound
// on the offset between them only from the echo of a random challenge it
// sent: the publisher stamped that echo after the viewer sent the challenge,
// whatever any queue did in between.

import { equal, toHex } from './bytes.js';
import {
  AGE_UNKNOWN, ANCHOR_LIFETIME_MS, CHALLENGE_INTERVAL_MS, CHALLENGE_LIFETIME_MS, CHALLENGE_RETRY_MS, DRIFT_PPM,
  FRESHNESS_MS, GUARD_MARGIN_MS, LOOSE_TRANSIT_MS, MAX_ECHOES, MAX_OUTSTANDING_CHALLENGES, TYPE_NAMES, TYPE_STATE,
} from './constants.js';
import { decodeChallenge, decodeHeader, decodeNames, decodeState, encodeChallenge, encodeHeader, encodeNames, encodeState } from './codec.js';
import { frameKey, open, seal } from './crypto.js';

function age(nowMs, confirmedAtMs) {
  if (confirmedAtMs === null || confirmedAtMs === undefined) return AGE_UNKNOWN;
  return Math.min(AGE_UNKNOWN, Math.max(0, Math.ceil(nowMs - confirmedAtMs)));
}

/** One publishing session: one epoch, one counter, one clock origin. */
export class Publisher {
  #key;
  #roomId;
  #epoch;
  #startedMs;
  #sequence = 0;
  #echoes = [];
  wantsNames = false;

  static async create({ roomSecret, roomId, epoch, startedMs }) {
    const publisher = new Publisher();
    publisher.#key = await frameKey(roomSecret, roomId, epoch);
    publisher.#roomId = roomId;
    publisher.#epoch = epoch;
    publisher.#startedMs = startedMs;
    return publisher;
  }

  /** Takes a viewer's challenge; true when a frame should be sent soon. */
  receive(message) {
    const challenge = decodeChallenge(message);
    if (!challenge) return false;
    if (challenge.wantsNames) this.wantsNames = true;
    if (!this.#echoes.some((nonce) => equal(nonce, challenge.nonce))) this.#echoes.push(challenge.nonce);
    // A flood of challenges must not grow without end; the oldest are retried.
    if (this.#echoes.length > 4 * MAX_ECHOES) this.#echoes.shift();
    return true;
  }

  get pendingEchoes() {
    return this.#echoes.length;
  }

  /**
   * `table` is `{link, demo, perInput, sourceKind, confirmedAtMs,
   * namesRevision, entries: [{input, lamps, confirmedAtMs}]}`.
   *
   * The echoes are taken and the clock is read in one synchronous step, so
   * the stamp is never earlier than the receipt of a challenge it answers.
   */
  state(table, clock) {
    const echoes = this.#echoes.splice(0, MAX_ECHOES);
    const nowMs = clock();
    const plaintext = encodeState({
      stampMs: Math.floor(nowMs - this.#startedMs),
      link: table.link,
      demo: table.demo ?? false,
      perInput: table.perInput ?? false,
      sourceKind: table.sourceKind ?? 0,
      tableAgeMs: age(nowMs, table.confirmedAtMs),
      namesRevision: table.namesRevision ?? 0,
      echoes,
      entries: table.entries.map(({ input, lamps, confirmedAtMs }) => ({ input, lamps, ageMs: age(nowMs, confirmedAtMs) })),
    });
    return this.#seal(TYPE_STATE, plaintext);
  }

  names({ namesRevision, names }, clock) {
    this.wantsNames = false;
    return this.#seal(TYPE_NAMES, encodeNames({ stampMs: Math.floor(clock() - this.#startedMs), namesRevision, names }));
  }

  #seal(type, plaintext) {
    // The counter is taken before the first await, so two calls never share it.
    const header = encodeHeader({ type, epoch: this.#epoch, sequence: this.#sequence++ });
    return seal(this.#key, this.#roomId, header, plaintext);
  }
}

/** A viewer of one room, from the moment its source starts. */
export class Viewer {
  #roomSecret;
  #roomId;
  #startedMs;
  #outstanding = new Map();
  #keys = new Map();
  #epoch = null;
  #sequence = -1;
  #stamp = -1;
  #anchors = [];
  #table = null;
  #names = new Map();
  #namesRevision = null;
  #namesStale = false;
  #publisherAbsent = false;
  #lastChallengeMs = null;
  #retries = 0;
  #transitMs = null;
  #transitAtMs = null;

  constructor({ roomSecret, roomId, startedMs }) {
    this.#roomSecret = roomSecret;
    this.#roomId = roomId;
    this.#startedMs = startedMs;
  }

  /** The bytes to send now. The caller supplies 16 fresh random bytes. */
  challenge(nowMs, nonce) {
    this.#prune(nowMs);
    this.#outstanding.set(toHex(nonce), nowMs);
    while (this.#outstanding.size > MAX_OUTSTANDING_CHALLENGES) this.#outstanding.delete(this.#outstanding.keys().next().value);
    this.#lastChallengeMs = nowMs;
    this.#retries += 1;
    return encodeChallenge({ nonce, wantsNames: this.#namesRevision === null || this.#namesStale });
  }

  /** Whether the schedule asks for a challenge at `nowMs`. */
  challengeDue(nowMs) {
    if (this.#publisherAbsent) return false;
    if (this.#lastChallengeMs === null) return true;
    const waited = nowMs - this.#lastChallengeMs;
    const tight = this.#transitMs !== null && nowMs - this.#transitAtMs < FRESHNESS_MS && this.#transitMs < LOOSE_TRANSIT_MS;
    if (tight && !this.#namesStale) return waited >= CHALLENGE_INTERVAL_MS;
    return waited >= CHALLENGE_RETRY_MS[Math.min(Math.max(this.#retries - 1, 0), CHALLENGE_RETRY_MS.length - 1)];
  }

  /** The relay says the publisher has gone, or come. Neither lights a lamp. */
  publisherPresence(present) {
    if (!present) this.#table = null;
    if (present && this.#publisherAbsent) {
      this.#lastChallengeMs = null;
      this.#retries = 0;
    }
    this.#publisherAbsent = !present;
  }

  /** Judges one message; returns `{accepted, reason}`. */
  async receive(message, clock) {
    let header;
    try {
      header = decodeHeader(message);
    } catch {
      return { accepted: false, reason: 'format' };
    }
    if (header.type !== TYPE_STATE && header.type !== TYPE_NAMES) return { accepted: false, reason: 'format' };
    const epoch = toHex(header.epoch);
    let key = this.#keys.get(epoch);
    key ??= await frameKey(this.#roomSecret, this.#roomId, header.epoch);
    const plaintext = await open(key, this.#roomId, message);
    if (!plaintext) return { accepted: false, reason: 'authentication' };
    // Only authentic epochs are worth remembering a key for.
    this.#keys.set(epoch, key);
    if (this.#keys.size > 4) this.#keys.delete(this.#keys.keys().next().value);

    let body;
    try {
      body = header.type === TYPE_STATE ? decodeState(plaintext) : decodeNames(plaintext);
    } catch {
      return { accepted: false, reason: 'format' };
    }
    // From here on nothing awaits, so no other message can interleave.
    const nowMs = clock();
    this.#prune(nowMs);
    const answered = (body.echoes ?? []).map((nonce) => toHex(nonce)).filter((nonce) => this.#outstanding.has(nonce));
    if (epoch !== this.#epoch) {
      // A session this viewer has not proved to be live: perhaps new,
      // perhaps a recording. Only an answer to our own challenge settles it.
      if (answered.length === 0) {
        return { accepted: false, reason: 'unanchored' };
      }
      this.#epoch = epoch;
      this.#sequence = -1;
      this.#stamp = -1;
      this.#anchors = [];
      this.#table = null;
      this.#names = new Map();
      this.#namesRevision = null;
      this.#namesStale = false;
    }
    if (header.sequence <= this.#sequence || body.stampMs < this.#stamp) return { accepted: false, reason: 'replay' };
    this.#sequence = header.sequence;
    this.#stamp = body.stampMs;

    if (header.type === TYPE_NAMES) {
      this.#names = new Map(body.names.map((n) => [n.input, { short: n.short, long: n.long }]));
      this.#namesRevision = body.namesRevision;
      this.#namesStale = false;
      return { accepted: true, reason: 'names' };
    }

    for (const nonce of answered) {
      this.#anchors.push({ sentMs: this.#outstanding.get(nonce), stampMs: body.stampMs });
      this.#outstanding.delete(nonce);
    }
    const offset = this.#offset(nowMs);
    if (offset === null) return { accepted: false, reason: 'unanchored' };
    this.#publisherAbsent = false;
    // Revision 0 means the publisher has no names to give.
    this.#namesStale = body.namesRevision !== 0 && this.#namesRevision !== body.namesRevision;

    const place = (ageMs) => (ageMs === AGE_UNKNOWN ? null : body.stampMs - ageMs + offset);
    const generatedMs = body.stampMs + offset;
    if (generatedMs > nowMs) {
      // Impossible while the assumptions hold, so nothing here can be trusted.
      this.#anchors = [];
      this.#table = null;
      return { accepted: false, reason: 'clock' };
    }
    this.#transitMs = nowMs - generatedMs;
    this.#transitAtMs = nowMs;
    // Names that never come must not keep a viewer on the one-second retry.
    if (this.#transitMs < LOOSE_TRANSIT_MS && !this.#namesStale) this.#retries = Math.min(this.#retries, 1);
    this.#table = {
      link: body.link,
      demo: body.demo,
      sourceKind: body.sourceKind,
      perInput: body.perInput,
      confirmedAtMs: body.perInput ? generatedMs : place(body.tableAgeMs),
      entries: new Map(body.entries.map((e) => [e.input, { lamps: e.lamps, confirmedAtMs: place(e.ageMs) }])),
    };
    return { accepted: true, reason: 'state' };
  }

  /**
   * The state of `input` at `nowMs`: `{kind: 'connecting' | 'noLink' |
   * 'clear' | 'lit', lamps, reason}`. It mirrors `TallyState.derive` in the
   * app, which stays the only authority there.
   */
  state(input, nowMs) {
    const unknown = (reason) => ({ kind: 'noLink', lamps: 0, reason });
    const waiting = () => (nowMs - this.#startedMs < FRESHNESS_MS ? { kind: 'connecting', lamps: 0 } : unknown('noData'));
    if (this.#publisherAbsent) return unknown('publisherAbsent');
    const table = this.#table;
    if (!table) return waiting();
    const entry = table.entries.get(input);
    const confirmedAtMs = table.perInput ? entry?.confirmedAtMs : table.confirmedAtMs;
    if (confirmedAtMs === null || confirmedAtMs === undefined || confirmedAtMs < this.#startedMs) return waiting();
    const elapsed = nowMs - confirmedAtMs;
    if (elapsed < 0) return unknown('clock');
    if (elapsed >= FRESHNESS_MS) return unknown('stale');
    if (!table.link) return unknown('linkDown');
    const lamps = entry?.lamps ?? 0;
    return { kind: lamps ? 'lit' : 'clear', lamps };
  }

  name(input) {
    return this.#names.get(input) ?? null;
  }

  get isDemo() {
    return this.#table?.demo ?? false;
  }

  /** The least offset the viewer clock can be ahead of the publisher's. */
  #offset(nowMs) {
    this.#anchors = this.#anchors.filter((a) => nowMs - a.sentMs <= ANCHOR_LIFETIME_MS);
    if (this.#anchors.length === 0) return null;
    // Drift is charged up to the end of the freshness window, since the
    // result is judged until then without being computed again.
    const bounds = this.#anchors.map(
      (a) => a.sentMs - a.stampMs - GUARD_MARGIN_MS - Math.ceil(((nowMs + FRESHNESS_MS - a.sentMs) * DRIFT_PPM) / 1e6),
    );
    const best = Math.max(...bounds);
    // Keep only a few anchors: the best now and the newest.
    if (this.#anchors.length > 4) {
      const keep = this.#anchors[bounds.indexOf(best)];
      this.#anchors = [keep, ...this.#anchors.filter((a) => a !== keep).slice(-3)];
    }
    return best;
  }

  #prune(nowMs) {
    for (const [nonce, sentMs] of this.#outstanding) {
      if (nowMs - sentMs > CHALLENGE_LIFETIME_MS) this.#outstanding.delete(nonce);
    }
  }
}
