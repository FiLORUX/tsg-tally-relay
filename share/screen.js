// What the sharer prints, in two forms. On a terminal: a few header lines,
// event lines appended above one status line that is redrawn and cut to the
// width, and the join link and its QR code once the relay has accepted the share. In log
// form (--log, or output not to a terminal): one line per event and per
// change of state, viewers, inputs or senders, and one a minute. Nothing in
// either form names a camera, and the log form never holds the join link,
// a lamp or a secret. Every string is here, for the tests.

import { AGE_PAD_MS } from './engine.js';
import { REFUSALS } from './tsl.js';

export const WORDS = Object.freeze({
  waitingForCode: 'Code shown once the relay accepts the share.',
  privacy: 'End-to-end encrypted; key in the join link only. The link grants view access.',
  newCode: 'old code revoked, its viewers disconnected',
  confirm: 'Y confirms',
  keys: 'N new code, C show code, Ctrl-C stop',
});

// The fixed short form of each state, used when the full name does not fit.
// A state is shown whole or as one of these, never cut at a word: 'SOURCE'
// or 'RELAY NO' would name no state.
const SHORT = Object.freeze({
  'no-reply': 'NO REPLY',
  backlog: 'BACKLOG',
  waiting: 'NO SOURCE',
  stale: 'STALE',
  connecting: 'CONNECTING',
  refused: 'REFUSED',
  unreachable: 'UNREACHABLE',
});

const TINT = Object.freeze({ RED: '31', GREEN: '32', YELLOW: '33' });
/** Beyond the 30 s an anchored viewer waits between challenges, with a margin. */
export const STALE_CHALLENGE_MS = 35_000;

/** 0.2 s under ten seconds, whole seconds above. */
export function seconds(ms) {
  return ms < 10_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

const FIELDS = Object.freeze({ any: 'LH, text or RH', left: 'LH', text: 'text', right: 'RH' });

/** The header line naming the TSL 5.0 tally fields read and the colour each TSL lamp lights. */
export function tallyLine({ lamp, swap, names }) {
  const [red, green] = swap ? ['green', 'red'] : ['red', 'green'];
  return `Tally      ${FIELDS[lamp]}; TSL ${red} RED, ${green} GREEN, amber YELLOW${names ? '' : '; names not shared'}`;
}

/** UTC to the second: `19:02:14Z`. */
export function clockTime(date) {
  return `${date.toISOString().slice(11, 19)}Z`;
}

function logTime(date) {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/**
 * The status as words: `{state, parts, log}`. `parts` are `{text, tint?}`,
 * most important first, since the line is cut at the terminal's width;
 * `log` is the event name and fields of the log form.
 */
export function describe(model) {
  const { relay, source } = model;
  // A final state is not a connection state: the stop is recorded and said
  // once, by the final line. Until it is written, nothing is claimed.
  if (relay.state === 'final') return { state: null, parts: [], log: null };
  if (model.prompt === 'new-code') {
    // All three parts are head: the count of events held follows the whole
    // prompt, so the width cuts the count and never the consequence.
    const parts = [{ text: 'NEW CODE?' }, { text: WORDS.confirm }, { text: WORDS.newCode }].map((part) => ({ ...part, head: true }));
    return { state: 'NEW CODE?', parts, log: null };
  }
  // The order is the order of importance: the line is cut at the width.
  const head = [];
  const fields = {};
  let state;
  let event;
  if (relay.state === 'accepted') {
    if (relay.noReplyMs !== undefined) {
      state = `RELAY NO REPLY ${seconds(relay.noReplyMs)}`;
      event = 'no-reply';
      fields.no_reply_ms = Math.round(relay.noReplyMs);
    } else if (relay.backlogMs !== undefined) {
      state = `UPLINK BACKLOG ${seconds(relay.backlogMs)}`;
      event = 'backlog';
      fields.backlog_ms = Math.round(relay.backlogMs);
    } else if (!source.heard) {
      state = 'WAITING FOR SOURCE';
      event = 'waiting';
    } else if (source.packetAgeMs >= 3000 || source.stale >= source.inputs) {
      // The state follows the inputs: header-only and screen-control
      // packets keep the packet age low while no display is confirmed.
      state = 'SOURCE STALE';
      event = 'stale';
    } else {
      state = 'SHARING';
      event = 'sharing';
    }
    head.push({ text: state, short: SHORT[event] });
  } else if (relay.state === 'connecting') {
    state = 'RELAY CONNECTING';
    event = 'connecting';
    head.push({ text: state, short: SHORT[event] });
    if (!model.shown) head.push({ text: WORDS.waitingForCode });
  } else {
    state = relay.state === 'refused' ? 'RELAY REFUSED CONNECTION' : 'RELAY UNREACHABLE';
    event = relay.state === 'refused' ? 'refused' : 'unreachable';
    head.push({ text: state, short: SHORT[event] }, { text: relay.detail });
    if (relay.retryInMs !== undefined) head.push({ text: `retry in ${seconds(relay.retryInMs)}` });
    fields.detail = relay.detail;
    if (relay.retryInMs !== undefined) fields.retry_ms = Math.round(relay.retryInMs);
  }
  // Warnings come straight after the state, so the width never cuts them.
  const warnings = [];
  if (source.heard) {
    if (source.senders.length > 1) warnings.push({ text: `senders ${source.senders.length}: ${source.senders.join(', ')}` });
    if (source.refreshMaxMs !== null && source.refreshMaxMs >= 2000) warnings.push({ text: `refresh max ${seconds(source.refreshMaxMs)}` });
    if (source.refused) warnings.push({ text: `refused ${source.refused}` });
    if (source.outside) warnings.push({ text: `outside 1-80: ${source.outside}` });
  }
  const viewers = [];
  if (relay.state === 'accepted') {
    let text = `viewers ${model.viewers ?? 0}`;
    if (model.paused) text += ', frames paused';
    viewers.push({ text });
    fields.viewers = model.viewers ?? 0;
    fields.frames = model.paused ? 'paused' : 'sent';
    fields.challenge_age_ms = model.challengeAgeMs === null ? '-' : Math.round(model.challengeAgeMs);
  }
  const lamps = [];
  const tail = [];
  if (source.heard) {
    const groups = [['RED', source.red], ['GREEN', source.green], ['YELLOW', source.yellow]]
      .filter(([, list]) => list.length)
      .map(([word, list]) => ({ word, list, tint: TINT[word] }));
    if (groups.length) lamps.push({ text: groups.map((g) => `${g.word} ${g.list.join(',')}`).join('  '), lamps: groups });
    tail.push({ text: source.stale ? `inputs ${source.inputs}, ${source.stale} stale` : `inputs ${source.inputs}` });
    tail.push({ text: `packet age ${seconds(source.packetAgeMs)}` });
  }
  // After a clock halt every published age is padded for SETTLE_MS: the
  // line says by how much and for how long, since it explains a lamp
  // reported stale sooner than its packets alone would make it.
  const settling = (source.settleLeftMs ?? 0) > 0 && (source.padMs ?? 0) > AGE_PAD_MS;
  if (settling) {
    tail.push({ text: `ages +${seconds(source.padMs)}, ${Math.ceil(source.settleLeftMs / 1000)} s left` });
  }
  // An anchored viewer challenges every 30 s: longer silence while viewers are reported is shown.
  if (relay.state === 'accepted' && (model.viewers ?? 0) > 0 && model.challengeAgeMs !== null && model.challengeAgeMs > STALE_CHALLENGE_MS) {
    tail.push({ text: `no challenge for ${seconds(model.challengeAgeMs)}` });
  }
  Object.assign(fields, {
    inputs: source.inputs,
    stale: source.stale,
    packet_age_ms: source.packetAgeMs === null ? '-' : Math.round(source.packetAgeMs),
    packets_refused: source.refused,
    outside: source.outside,
    senders: source.senders.length ? source.senders.join(',') : '-',
    refresh_max_ms: source.refreshMaxMs === null ? '-' : Math.round(source.refreshMaxMs),
  });
  if (settling) {
    fields.settle_pad_ms = Math.round(source.padMs);
    fields.settle_left_s = Math.ceil(source.settleLeftMs / 1000);
  }
  // The state and its own detail: nothing is placed between them.
  for (const part of head) part.head = true;
  return { state, parts: [...head, ...warnings, ...lamps, ...viewers, ...tail], log: { event, fields } };
}

/**
 * The parts as one line of at most `width` characters, tinted only when
 * `colour` is true. The line is the first parts in order, each whole: a part
 * cut at a character could show a number that was not there (RED 3,7,1 for
 * 3,7,12). The first part that does not fit ends the line, so a later part
 * never stands without an earlier one. The state is whole or its fixed short
 * form, never cut at a word. The lit colours are one group: when any input is
 * left out, the group ends with the count of lit inputs not shown
 * (RED 3,7  +2 lit), so a lit colour is never absent without a mark.
 */
export function line(parts, { width = Infinity, colour = false } = {}) {
  const at = parts.findIndex((p) => p.lamps);
  const mark = at < 0 ? '' : `+${parts[at].lamps.reduce((n, g) => n + g.list.length, 0)} lit`;
  // Room kept for the mark while a part ahead of the colours is placed, so
  // a part ahead never takes the room the mark needs.
  const keep = (i) => (mark && i < at ? 2 + mark.length : 0);
  let out = '';
  let length = 0;
  for (const [i, part] of parts.entries()) {
    const gap = i === 0 ? '' : '  ';
    const room = width - length - gap.length;
    let shown;
    if (part.lamps) shown = lampGroup(part.lamps, room);
    else if (i === 0) shown = stateName(part, room, keep(0));
    else shown = part.text.length + keep(i) <= room ? [{ text: part.text }] : null;
    if (!shown) {
      // The colours are not reached: they are still marked.
      if (mark && i > 0 && i <= at) out += `  ${mark}`;
      break;
    }
    const text = shown.map((s) => (colour && (s.tint ?? part.tint) ? `\x1b[${s.tint ?? part.tint}m${s.text}\x1b[39m` : s.text)).join('  ');
    out += gap + text;
    length += gap.length + shown.reduce((n, s, k) => n + s.text.length + (k ? 2 : 0), 0);
    if (shown.partial) break;
  }
  return out;
}

/**
 * The state whole, or its short form, with `keep` columns left for the
 * mark of the colours; failing that, without them (the line then ends).
 */
function stateName(part, room, keep) {
  for (const text of [part.text, part.short]) if (text && text.length + keep <= room) return [{ text }];
  for (const text of [part.text, part.short]) if (text && text.length <= room) return Object.assign([{ text }], { partial: keep > 0 });
  return null;
}

// The most lamp entries that fit, in the order RED, GREEN, YELLOW and within
// a colour ascending, then the count of entries left out. A colour is never
// shown after one that was left out. The count is of entries, not inputs:
// an input lit in two colours whose second is left out is counted, so no
// colour is ever absent without the mark.
function lampGroup(groups, room) {
  const total = groups.reduce((n, g) => n + g.list.length, 0);
  for (let kept = total; kept >= 0; kept -= 1) {
    const segments = [];
    let left = kept;
    for (const g of groups) {
      if (left <= 0) break;
      const take = g.list.slice(0, left);
      left -= take.length;
      segments.push({ text: `${g.word} ${take.join(',')}`, tint: g.tint });
    }
    if (kept < total) segments.push({ text: `+${total - kept} lit` });
    const length = segments.reduce((n, s, k) => n + s.text.length + (k ? 2 : 0), 0);
    if (length <= room) return Object.assign(segments, { partial: kept < total });
  }
  return null;
}

/** `key=value` pairs; a value holding a space or a quote is written as a JSON string. */
export function logLine(date, event, fields = {}) {
  const pairs = Object.entries(fields).map(([k, v]) => `${k}=${/[\s"]/.test(String(v)) ? JSON.stringify(String(v)) : v}`);
  return [logTime(date), event, ...pairs].join(' ');
}

/** An event as `{text}` for the terminal and `{event, fields}` for the log; null to show nothing. */
export function eventWords(event) {
  switch (event.type) {
    case 'sender':
      return {
        text: event.senders.length > 1 ? `sender ${event.address}; senders ${event.senders.length}: ${event.senders.join(', ')}` : `sender ${event.address}`,
        event: 'sender',
        fields: { address: event.address, senders: event.senders.join(',') },
      };
    case 'refused':
      return {
        text: `refused from ${event.address}: ${REFUSALS[event.reason]}${event.count > 1 ? ` (${event.count} so far)` : ''}`,
        event: 'packet-refused',
        fields: { address: event.address, reason: event.reason, count: event.count },
      };
    case 'halt':
      // What was observed: the monotonic clock fell behind the reference. A
      // suspend and, where the reference is the wall clock, a forward step of
      // it read the same, and are handled the same.
      return {
        text: `monotonic clock ${seconds(event.lostMs)} behind ${event.reference ?? 'wall'} clock: table discarded, TCP connections closed, new session; ages padded ${seconds(event.settlePadMs ?? 0)} for 240 s`,
        event: 'clock-behind',
        fields: { behind_ms: Math.round(event.lostMs), reference: event.reference ?? 'wall', settle_pad_ms: event.settlePadMs ?? 0 },
      };
    case 'stall':
      return {
        text: `event loop stopped ${seconds(event.gapMs)}: table discarded, TCP connections closed, packets dropped until the receive queue is empty`,
        event: 'stall',
        fields: { gap_ms: Math.round(event.gapMs) },
      };
    case 'drained':
      return { text: `receive queue empty; ${event.dropped} ${event.dropped === 1 ? 'packet' : 'packets'} dropped`, event: 'drained', fields: { dropped: event.dropped } };
    case 'revoked':
      return { text: 'old code revoked', event: 'old-code-revoked', fields: { created: event.created } };
    case 'revocation-pending':
      return { text: `old code revocation pending: ${event.detail}`, event: 'old-code-pending', fields: { detail: event.detail } };
    case 'no-packet':
      return {
        text: `no packet on UDP or TCP ${event.port} for 10 s`,
        event: 'no-packet',
        fields: { port: event.port },
      };
    case 'public':
      return {
        text: `port ${event.port} open on ${event.address}, a public address; any host reaching it can set the tally`,
        event: 'public-address',
        fields: { address: event.address, port: event.port },
      };
    case 'code-kept':
      return { text: 'code kept; --show prints the join link on a terminal', event: 'code-kept', fields: { show: '--show prints the join link on a terminal' } };
    case 'new-code':
      return { text: 'new code; the old one is revoked once the relay is reached', event: 'new-code', fields: {} };
    default:
      return null;
  }
}

/**
 * The terminal form. `out` is a TTY stream. While a QR code is on screen
 * (`hold`), event lines are held and counted on the status line: the code
 * can fill the window, and each line printed under it would scroll away a
 * row of it, its quiet zone first and then its finder patterns.
 */
export class TerminalScreen {
  #out;
  #colour;
  #status = [];
  #held = [];
  #holdTimer = null;

  constructor(out, { colour }) {
    this.#out = out;
    this.#colour = colour;
  }

  get columns() {
    return this.#out.columns || 80;
  }

  get rows() {
    return this.#out.rows || 24;
  }

  /** Lines above the status line, which is drawn again below them. */
  print(lines) {
    this.#out.write(`\r\x1b[2K${lines.join('\n')}\n`);
    this.#draw();
  }

  event(words, date) {
    const text = `${clockTime(date)}  ${words.text}`;
    if (this.#holdTimer === null) {
      this.print([text]);
      return;
    }
    this.#held.push(text);
    this.#draw();
  }

  /** Holds event lines for `ms`; a second call starts the period again. */
  hold(ms) {
    if (this.#holdTimer !== null) clearTimeout(this.#holdTimer);
    this.#holdTimer = setTimeout(() => this.release(), ms);
    this.#holdTimer.unref?.();
  }

  /** Prints the lines held, in order, and holds no more. */
  release() {
    if (this.#holdTimer !== null) clearTimeout(this.#holdTimer);
    this.#holdTimer = null;
    const held = this.#held.splice(0);
    if (held.length) this.print(held);
  }

  status(parts) {
    this.#status = parts;
    this.#draw();
  }

  #draw() {
    let parts = this.#status;
    if (this.#held.length) {
      const at = Math.max(1, parts.findLastIndex((part) => part.head) + 1);
      parts = [...parts.slice(0, at), { text: `events held ${this.#held.length}` }, ...parts.slice(at)];
    }
    // One column short of the width: a full line wraps on some terminals.
    this.#out.write(`\r\x1b[2K${line(parts, { width: this.columns - 1, colour: this.#colour })}`);
  }

  /** The last status line, kept on screen, after any line held. */
  end(parts) {
    this.release();
    this.#status = parts;
    this.#draw();
    this.#out.write('\n');
  }
}

/** The log form. */
export class LogScreen {
  #out;
  #last = null;
  #lastAt = 0;
  #lastEvent = null;

  constructor(out) {
    this.#out = out;
  }

  write(date, event, fields) {
    this.#out.write(`${logLine(date, event, fields)}\n`);
  }

  event(words, date) {
    this.write(date, words.event, words.fields);
  }

  /**
   * One line when the state, viewers, frames sent or paused, inputs or
   * senders change, and once a minute (`nowMs` monotonic).
   */
  status(described, date, nowMs) {
    if (!described.log) return;
    const { event, fields } = described.log;
    // A retry after a failure would double every failure line. The attempt
    // ends within the socket's connect timeout in a state that is written.
    if (event === 'connecting' && (this.#lastEvent === 'unreachable' || this.#lastEvent === 'refused')) return;
    const key = [event, fields.viewers, fields.frames, fields.inputs, fields.senders, fields.detail].join('|');
    if (key === this.#last && nowMs - this.#lastAt < 60_000) return;
    this.#last = key;
    this.#lastAt = nowMs;
    this.#lastEvent = event;
    this.write(date, event, fields);
  }
}
