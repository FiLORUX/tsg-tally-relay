// The byte layouts of relay protocol version 1. All integers are big-endian.
// Decoders are strict: a length that does not add up, a reserved bit, an
// input out of range or out of order rejects the whole message, because a
// message this code cannot account for must never light a lamp.

import { concat, fromBase64Url, toBase64Url, utf8 } from './bytes.js';
import {
  CHALLENGE_BYTES, CHALLENGE_WANTS_NAMES, EPOCH_BYTES, FLAG_DEMO, FLAG_LINK, FLAG_PER_INPUT, HEADER_BYTES,
  LONG_NAME_BYTES, MAX_ECHOES, MAX_INPUT, NONCE_BYTES, ROOM_ID_BYTES, SECRET_BYTES, SHORT_NAME_BYTES,
  TYPE_CHALLENGE, VERSION,
} from './constants.js';

class Writer {
  #parts = [];
  u8(value) { this.#parts.push(Uint8Array.of(value)); return this; }
  u16(value) { return this.u8((value >> 8) & 0xff).u8(value & 0xff); }
  u64(value) {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
    this.#parts.push(bytes);
    return this;
  }
  bytes(value) { this.#parts.push(value); return this; }
  done() { return concat(...this.#parts); }
}

class Reader {
  #bytes;
  #at = 0;
  constructor(bytes) { this.#bytes = bytes; }
  bytes(length) {
    if (this.#at + length > this.#bytes.length) throw new RangeError('message is short');
    const out = this.#bytes.slice(this.#at, this.#at + length);
    this.#at += length;
    return out;
  }
  u8() { return this.bytes(1)[0]; }
  u16() { return (this.u8() << 8) | this.u8(); }
  u64() {
    const value = new DataView(this.bytes(8).buffer).getBigUint64(0);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('number is too large');
    return Number(value);
  }
  end() {
    if (this.#at !== this.#bytes.length) throw new RangeError('message is long');
  }
}

export function encodeHeader({ type, epoch, sequence }) {
  return new Writer().u8(VERSION).u8(type).bytes(epoch).u64(sequence).done();
}

export function decodeHeader(message) {
  const reader = new Reader(message.subarray(0, HEADER_BYTES));
  const version = reader.u8();
  if (version !== VERSION) throw new RangeError('unknown protocol version');
  return { type: reader.u8(), epoch: reader.bytes(EPOCH_BYTES), sequence: reader.u64() };
}

/**
 * `entries` are `{input, lamps, ageMs}`, inputs ascending. Ages are carried
 * per entry only in per-input mode (TSL); otherwise one table age covers all.
 */
export function encodeState(state) {
  const flags = (state.link ? FLAG_LINK : 0) | (state.demo ? FLAG_DEMO : 0) | (state.perInput ? FLAG_PER_INPUT : 0);
  const writer = new Writer()
    .u64(state.stampMs).u8(flags).u8(state.sourceKind).u16(state.tableAgeMs).u16(state.namesRevision)
    .u8(state.echoes.length);
  for (const echo of state.echoes) writer.bytes(echo);
  writer.u8(state.entries.length);
  for (const entry of state.entries) {
    writer.u8(entry.input).u8(entry.lamps);
    if (state.perInput) writer.u16(entry.ageMs);
  }
  return writer.done();
}

export function decodeState(plaintext) {
  const reader = new Reader(plaintext);
  const stampMs = reader.u64();
  const flags = reader.u8();
  if (flags & ~(FLAG_LINK | FLAG_DEMO | FLAG_PER_INPUT)) throw new RangeError('reserved flag set');
  const perInput = Boolean(flags & FLAG_PER_INPUT);
  const sourceKind = reader.u8();
  const tableAgeMs = reader.u16();
  const namesRevision = reader.u16();
  const echoCount = reader.u8();
  if (echoCount > MAX_ECHOES) throw new RangeError('too many echoes');
  const echoes = Array.from({ length: echoCount }, () => reader.bytes(NONCE_BYTES));
  const entryCount = reader.u8();
  if (entryCount > MAX_INPUT) throw new RangeError('too many inputs');
  const entries = [];
  let previous = 0;
  for (let i = 0; i < entryCount; i += 1) {
    const input = reader.u8();
    const lamps = reader.u8();
    if (input <= previous || input > MAX_INPUT) throw new RangeError('input out of range or order');
    if (lamps > 7) throw new RangeError('unknown lamp');
    previous = input;
    entries.push({ input, lamps, ageMs: perInput ? reader.u16() : tableAgeMs });
  }
  reader.end();
  return {
    stampMs, link: Boolean(flags & FLAG_LINK), demo: Boolean(flags & FLAG_DEMO), perInput, sourceKind,
    tableAgeMs, namesRevision, echoes, entries,
  };
}

/** Cuts `text` to at most `limit` bytes of UTF-8 without splitting a character. */
export function truncateUtf8(text, limit) {
  let out = '';
  let length = 0;
  for (const character of text) {
    length += utf8(character).length;
    if (length > limit) break;
    out += character;
  }
  return out;
}

export function encodeNames({ stampMs, namesRevision, names }) {
  const writer = new Writer().u64(stampMs).u16(namesRevision).u8(names.length);
  for (const { input, short = '', long = '' } of names) {
    const shortBytes = utf8(truncateUtf8(short, SHORT_NAME_BYTES));
    const longBytes = utf8(truncateUtf8(long, LONG_NAME_BYTES));
    writer.u8(input).u8(shortBytes.length).bytes(shortBytes).u8(longBytes.length).bytes(longBytes);
  }
  return writer.done();
}

export function decodeNames(plaintext) {
  const reader = new Reader(plaintext);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const stampMs = reader.u64();
  const namesRevision = reader.u16();
  const count = reader.u8();
  if (count > MAX_INPUT) throw new RangeError('too many names');
  const names = [];
  let previous = 0;
  for (let i = 0; i < count; i += 1) {
    const input = reader.u8();
    if (input <= previous || input > MAX_INPUT) throw new RangeError('input out of range or order');
    previous = input;
    const shortLength = reader.u8();
    if (shortLength > SHORT_NAME_BYTES) throw new RangeError('short name is too long');
    const short = decoder.decode(reader.bytes(shortLength));
    const longLength = reader.u8();
    if (longLength > LONG_NAME_BYTES) throw new RangeError('long name is too long');
    names.push({ input, short, long: decoder.decode(reader.bytes(longLength)) });
  }
  reader.end();
  return { stampMs, namesRevision, names };
}

export function encodeChallenge({ nonce, wantsNames = false }) {
  return new Writer().u8(VERSION).u8(TYPE_CHALLENGE).u8(wantsNames ? CHALLENGE_WANTS_NAMES : 0).bytes(nonce).done();
}

export function decodeChallenge(message) {
  if (message.length !== CHALLENGE_BYTES || message[0] !== VERSION || message[1] !== TYPE_CHALLENGE) return null;
  if (message[2] & ~CHALLENGE_WANTS_NAMES) return null;
  return { wantsNames: Boolean(message[2] & CHALLENGE_WANTS_NAMES), nonce: message.slice(3) };
}

/** The link in the QR code. Everything secret is in the fragment. */
export function encodeJoinLink({ host, roomId, roomSecret }) {
  return `https://${host}/j#${VERSION}.${toBase64Url(roomId)}.${toBase64Url(roomSecret)}`;
}

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** Reads a join link in its https or thasttally form, or returns null. */
export function decodeJoinLink(link) {
  const match = /^(?:https:\/\/([^/#?]+)\/j|thasttally:\/\/join\/([^/#?]+))#1\.([^.]+)\.([^.]+)$/.exec(link);
  if (!match) return null;
  const host = match[1] ?? match[2];
  const roomId = fromBase64Url(match[3], ROOM_ID_BYTES);
  const roomSecret = fromBase64Url(match[4], SECRET_BYTES);
  return HOST.test(host) && roomId && roomSecret ? { host, roomId, roomSecret } : null;
}
