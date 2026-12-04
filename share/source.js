// The TSL source as the sharer sees it: the table, and the facts an operator
// needs to trust it. Who is setting the tally (TSL has no authentication, so
// every sender that reaches the port is listed), what was refused and why,
// and how often each display is repeated. Pure; times are the engine's
// monotonic milliseconds.

import { FRESHNESS_MS, LAMP_GREEN, LAMP_RED, LAMP_YELLOW, MAX_INPUT } from '../protocol/constants.js';
import { parsePacket, TslTable } from './tsl.js';

/** A sender silent for longer than this is no longer counted as setting the tally. */
export const SENDER_WINDOW_MS = 10_000;
/** The window over which the longest interval between confirmations is reported. */
export const REFRESH_WINDOW_MS = 60_000;

export class TslSource {
  #mapping;
  #allowed;
  #names;
  #table;
  #senders = new Map();
  #refused = 0;
  #refusedBy = new Map();
  #outside = new Set();
  #previous = new Map();
  #intervals = [];
  #packets = 0;

  /** `allowed`: a Set of sender addresses, or null for any. */
  constructor({ mapping, allowed = null, names = true }) {
    this.#mapping = mapping;
    this.#allowed = allowed;
    this.#names = names;
    this.#table = new TslTable(mapping);
  }

  /** Forgets every confirmation: after the clock or the event loop stopped. */
  discard() {
    this.#table = new TslTable(this.#mapping);
    this.#previous.clear();
    this.#intervals = [];
  }

  get heardAt() {
    return this.#table.heardAt;
  }

  get packets() {
    return this.#packets;
  }

  /**
   * One packet from `address`, read at `at`. Returns `{accepted: true, sender}`
   * (`sender` true when the address was not setting the tally a moment ago),
   * or `{accepted: false, reason}` with a key of REFUSALS.
   */
  packet(bytes, address, at) {
    if (this.#allowed && !this.#allowed.has(address)) return this.refuse(address, 'sender');
    const { packet, refused } = parsePacket(bytes);
    if (refused) return this.refuse(address, refused);
    this.#packets += 1;
    const known = this.#senders.get(address);
    const sender = known === undefined || at - known > SENDER_WINDOW_MS;
    this.#senders.set(address, at);
    for (const display of packet.displays) {
      if (display.index !== 0xffff && (display.index < 1 || display.index > MAX_INPUT)) this.#outside.add(display.index);
    }
    this.#table.apply(packet, at);
    for (const [index, confirmedAt] of this.#table.confirmations) {
      if (confirmedAt !== at) continue;
      const before = this.#previous.get(index);
      if (before !== undefined && at > before) this.#interval(at, at - before);
      this.#previous.set(index, at);
    }
    return { accepted: true, sender };
  }

  /** Keeps the longest interval per second of the window, so memory stays bounded. */
  #interval(at, ms) {
    const second = Math.floor(at / 1000);
    const last = this.#intervals[this.#intervals.length - 1];
    if (last && last.second === second) last.ms = Math.max(last.ms, ms);
    else this.#intervals.push({ second, at, ms });
    while (this.#intervals.length > REFRESH_WINDOW_MS / 1000 + 1) this.#intervals.shift();
  }

  /** Counts a refusal; true in `first` when this sender has not had this reason before. */
  refuse(address, reason) {
    this.#refused += 1;
    const key = `${address} ${reason}`;
    const count = (this.#refusedBy.get(key) ?? 0) + 1;
    this.#refusedBy.set(key, count);
    return { accepted: false, reason, first: count === 1, count };
  }

  /** Inputs 1 to 80 heard, ascending, dark ones included: `{input, lamps, confirmedAt}`. */
  inputs() {
    const out = [];
    for (const [index, confirmedAt] of this.#table.confirmations) {
      if (index >= 1 && index <= MAX_INPUT) out.push({ input: index, lamps: this.#table.lamps.get(index) ?? 0, confirmedAt });
    }
    return out.sort((a, b) => a.input - b.input);
  }

  /** Names of inputs 1 to 80, ascending, as `[{input, short, long}]`; none when names are off. */
  names() {
    if (!this.#names) return [];
    const out = [];
    for (const [index, label] of this.#table.names) {
      if (index >= 1 && index <= MAX_INPUT && label) out.push({ input: index, short: label, long: '' });
    }
    return out.sort((a, b) => a.input - b.input);
  }

  /** Addresses that sent an accepted packet within the sender window, ascending. */
  senders(now) {
    return [...this.#senders].filter(([, at]) => now - at <= SENDER_WINDOW_MS).map(([address]) => address).sort(byAddress);
  }

  /**
   * What the screen and the log report at `now`. Colours are listed for
   * fresh inputs only. `padMs` is the pad the engine adds to every age it
   * publishes: ages here carry it too, so an input is reported fresh exactly
   * while the viewers show it.
   */
  stats(now, padMs = 0) {
    const inputs = this.inputs();
    const fresh = inputs.filter((e) => now - e.confirmedAt + padMs < FRESHNESS_MS);
    const lit = (bit) => fresh.filter((e) => e.lamps & bit).map((e) => e.input);
    this.#intervals = this.#intervals.filter((i) => now - i.at <= REFRESH_WINDOW_MS);
    return {
      inputs: inputs.length,
      stale: inputs.length - fresh.length,
      red: lit(LAMP_RED),
      green: lit(LAMP_GREEN),
      yellow: lit(LAMP_YELLOW),
      packetAgeMs: this.#table.heardAt === null ? null : now - this.#table.heardAt + padMs,
      refused: this.#refused,
      outside: this.#outside.size,
      senders: this.senders(now),
      refreshMaxMs: this.#intervals.reduce((max, i) => (max === null || i.ms > max ? i.ms : max), null),
    };
  }
}

function byAddress(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 4; i += 1) if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}
