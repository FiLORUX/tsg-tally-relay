// TSL UMD protocol version 5.0, the wire layer: packets, TCP framing, the lamp
// mapping and the table that confirms each display on its own. Ported from
// the app's TSLPacket.swift, whose fixtures test/share.tsl.test.js replays.
// Pure: bytes and times in, values out.
//
// A packet, little-endian throughout:
//
//   PBC     2  byte count of the rest of the packet
//   VER     1  version, 0
//   FLAGS   1  bit 0: text is UTF-16LE (else UTF-8); bit 1: screen control
//              data follows, not display messages
//   SCREEN  2  screen index, 0xFFFF for every screen
//   then zero or more display messages:
//   INDEX   2  display index, 0xFFFF for every display
//   CONTROL 2  bits 0-1 right tally, 2-3 text tally, 4-5 left tally,
//              6-7 brightness; bit 15: control data instead of text
//   LENGTH  2  byte count of the text (or control data)
//   TEXT    LENGTH bytes
//
// A tally value is 0 off, 1 red, 2 green, 3 amber. Over UDP each datagram is
// one packet. Over TCP packets are framed: DLE (0xFE) STX (0x02) opens one,
// and a DLE inside it is sent twice.

import { LAMP_GREEN, LAMP_RED, LAMP_YELLOW, MAX_INPUT, SHORT_NAME_BYTES } from '../protocol/constants.js';
import { truncateUtf8 } from '../protocol/codec.js';

export const DEFAULT_PORT = 8900;
export const BROADCAST = 0xffff;
export const COLOUR = Object.freeze({ off: 0, red: 1, green: 2, amber: 3 });
export const LAMPS = Object.freeze(['any', 'left', 'text', 'right']);

/** Why a packet was refused, in the words the screen and the log use. */
export const REFUSALS = Object.freeze({
  tsl31: 'TSL 3.1 packets; this sharer reads TSL UMD 5.0',
  short: 'shorter than a TSL 5.0 header',
  count: 'byte count differs from the packet length',
  version: 'version byte not 0',
  cut: 'display message cut short',
  overrun: 'text runs past the packet end',
  utf16: 'odd UTF-16 text length',
  sender: 'sender not in --from',
});

const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });
const utf16 = new TextDecoder('utf-16le', { ignoreBOM: true });
/** Swift's CharacterSet.whitespaces: space separators and the tab, nothing else. */
const EDGE_SPACE = /^[\t\p{Zs}]+|[\t\p{Zs}]+$/gu;

const le16 = (bytes, offset) => bytes[offset] | (bytes[offset + 1] << 8);

/**
 * Reads one whole packet: `{packet: {screen, displays}}`, or `{refused}` with
 * a key of REFUSALS. A packet whose byte count disagrees with its size, or
 * whose message runs past its end, is refused whole: part of a packet could
 * give a display a tally it no longer has.
 */
export function parsePacket(bytes) {
  // TSL 3.1 is 18 bytes with the address byte's top bit set; as TSL 5.0 that
  // first byte alone would declare at least 128 more bytes than it has.
  if (bytes.length === 18 && bytes[0] >= 0x80) return { refused: 'tsl31' };
  if (bytes.length < 6) return { refused: 'short' };
  if (le16(bytes, 0) + 2 !== bytes.length) return { refused: 'count' };
  if (bytes[2] !== 0) return { refused: 'version' };
  const flags = bytes[3];
  const screen = le16(bytes, 4);
  const displays = [];
  // Screen control data carries no display messages.
  if (flags & 0x02) return { packet: { screen, displays } };
  const wide = (flags & 0x01) !== 0;
  let offset = 6;
  while (offset < bytes.length) {
    if (bytes.length - offset < 6) return { refused: 'cut' };
    const index = le16(bytes, offset);
    const control = le16(bytes, offset + 2);
    const length = le16(bytes, offset + 4);
    const start = offset + 6;
    if (start + length > bytes.length) return { refused: 'overrun' };
    const body = bytes.subarray(start, start + length);
    let label = null;
    if (!(control & 0x8000)) {
      if (wide && length % 2 !== 0) return { refused: 'utf16' };
      label = (wide ? utf16 : utf8).decode(body).replace(EDGE_SPACE, '');
    }
    displays.push({
      index,
      right: control & 0x03,
      text: (control >> 2) & 0x03,
      left: (control >> 4) & 0x03,
      brightness: (control >> 6) & 0x03,
      label,
    });
    offset = start + length;
  }
  return { packet: { screen, displays } };
}

/** Splits a TCP byte stream into packets by their DLE/STX framing. */
export class Deframer {
  static DLE = 0xfe;
  static STX = 0x02;
  /** No TSL 5 packet is this long; a frame that grows past it is noise. */
  static LIMIT = 4096;

  #buffer = [];
  #inPacket = false;
  #afterDle = false;

  /**
   * Takes the next bytes; returns the packets they complete, unstuffed. A
   * packet is complete when it holds as many bytes as its own count says; a
   * new DLE STX before then abandons the partial one.
   */
  feed(bytes) {
    const packets = [];
    for (const byte of bytes) {
      if (this.#afterDle) {
        this.#afterDle = false;
        if (byte === Deframer.STX) {
          this.#buffer = [];
          this.#inPacket = true;
          continue;
        } else if (byte === Deframer.DLE) {
          if (!this.#inPacket) continue;
          this.#buffer.push(Deframer.DLE);
        } else {
          // A lone DLE is not valid framing: drop the packet and wait for
          // the next DLE STX.
          this.#inPacket = false;
          this.#buffer = [];
          continue;
        }
      } else if (byte === Deframer.DLE) {
        this.#afterDle = true;
        continue;
      } else {
        if (!this.#inPacket) continue;
        this.#buffer.push(byte);
      }
      if (this.#buffer.length >= 2) {
        const expected = le16(this.#buffer, 0) + 2;
        if (this.#buffer.length === expected) {
          packets.push(Uint8Array.from(this.#buffer));
          this.#buffer = [];
          this.#inPacket = false;
        } else if (this.#buffer.length > Deframer.LIMIT || this.#buffer.length > expected) {
          this.#buffer = [];
          this.#inPacket = false;
        }
      }
    }
    return packets;
  }
}

/**
 * Which of a display's three tallies are read, and which TSL colour lights
 * RED and which GREEN: by default any tally, TSL red for RED, TSL green for
 * GREEN; the two can be swapped for a sender wired the other way. Amber is
 * the third tally colour, YELLOW, whatever the swap, and never lights RED or
 * GREEN, as in the app.
 */
export class Mapping {
  constructor({ lamp = 'any', red = COLOUR.red, green = COLOUR.green } = {}) {
    if (!LAMPS.includes(lamp)) throw new RangeError(`unknown tally lamp ${lamp}`);
    this.lamp = lamp;
    this.red = red;
    this.green = green;
  }

  static swapped(lamp = 'any') {
    return new Mapping({ lamp, red: COLOUR.green, green: COLOUR.red });
  }

  /** Whether RED and GREEN are TSL red and green, one each. */
  get isValid() {
    const choosable = [COLOUR.red, COLOUR.green];
    return choosable.includes(this.red) && choosable.includes(this.green) && this.red !== this.green;
  }

  /** The lamp bits (protocol/constants.js) a display message means. */
  lamps(display) {
    const colours = this.lamp === 'any' ? [display.left, display.text, display.right] : [display[this.lamp]];
    let lamps = 0;
    if (colours.some((c) => matches(c, this.red))) lamps |= LAMP_RED;
    if (colours.some((c) => matches(c, this.green))) lamps |= LAMP_GREEN;
    if (colours.includes(COLOUR.amber)) lamps |= LAMP_YELLOW;
    return lamps;
  }
}

/** A lamp's colour is `wanted` only when that is red or green exactly. */
function matches(colour, wanted) {
  return (wanted === COLOUR.red || wanted === COLOUR.green) && colour === wanted;
}

/**
 * The tally table of a TSL 5 sender, display by display. Each display is
 * confirmed only by a message for it (or for every display), so a display
 * the sender has not mentioned for three seconds goes stale while the others
 * stay current. Times are the caller's monotonic milliseconds.
 *
 * Only displays 1 to MAX_INPUT are kept: no other can be published, and a
 * sender (or any host that reaches the port) could otherwise name all 65 535
 * indices and make each broadcast message walk them, stalling the event loop
 * for seconds. The table is bounded at MAX_INPUT entries, so is a broadcast.
 */
export class TslTable {
  lamps = new Map();
  names = new Map();
  confirmations = new Map();
  heardAt = null;

  /** `followed`: a display a broadcast reaches before the sender has named it. */
  constructor(mapping, followed = null) {
    this.mapping = mapping;
    this.followed = followed;
  }

  apply(packet, at) {
    this.heardAt = at;
    for (const display of packet.displays) {
      const lit = this.mapping.lamps(display);
      const broadcast = display.index === BROADCAST;
      if (!broadcast && (display.index < 1 || display.index > MAX_INPUT)) continue;
      let targets = [display.index];
      if (broadcast) {
        targets = [...this.lamps.keys()];
        if (this.followed !== null && !this.lamps.has(this.followed)) targets.push(this.followed);
      }
      for (const index of targets) {
        this.lamps.set(index, lit);
        this.confirmations.set(index, at);
        // A broadcast never renames, and an empty label keeps the old name.
        // The names frame carries SHORT_NAME_BYTES, so no more is kept.
        if (!broadcast && display.label) this.names.set(index, truncateUtf8(display.label, SHORT_NAME_BYTES));
      }
    }
  }
}
