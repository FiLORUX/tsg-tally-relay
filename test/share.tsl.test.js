// TSL UMD 5.0 from bytes, for the headless sharer: packets, framing, the lamp
// mapping and the table that confirms each display on its own. The vectors
// are the app's own (TSLTests.swift, `TSLFixture`), assembled field by field
// from the protocol layout, not captured from a sender; the UTF-16 one
// carries a different label.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { LAMP_GREEN, LAMP_RED, LAMP_YELLOW, MAX_INPUT, SHORT_NAME_BYTES } from '../protocol/constants.js';
import { TslSource } from '../share/source.js';
import { COLOUR, Deframer, Mapping, parsePacket, TslTable } from '../share/tsl.js';

const hex = (text) => Uint8Array.from(text.trim().split(/\s+/), (b) => parseInt(b, 16));
const join = (...parts) => Uint8Array.from(parts.flatMap((p) => [...p]));

const TSL = {
  cam1Red: hex('0f 00 00 00 00 00 01 00 d1 00 05 00 43 41 4d 20 31'),
  twoDisplays: hex('1a 00 00 00 00 00 01 00 c8 00 05 00 43 41 4d 20 31 02 00 f0 00 05 00 43 41 4d 20 32'),
  utf16: hex('1a 00 00 01 00 00 03 00 c2 00 10 00 43 00 61 00 6d 00 65 00 72 00 61 00 20 00 fc 00'),
  broadcastOff: hex('0a 00 00 00 ff ff ff ff c0 00 00 00'),
  controlData: hex('0c 00 00 00 00 00 04 00 c1 80 02 00 01 02'),
  screenControl: hex('06 00 00 02 00 00 00 00'),
  overrun: hex('0d 00 00 00 00 00 01 00 c1 00 05 00 43 41 4d'),
  oddUtf16: hex('0d 00 00 01 00 00 03 00 c2 00 03 00 61 62 63'),
  dleInside: hex('0d 00 00 00 00 00 fe 01 c1 00 03 00 43 41 4d'),
  dleInsideFramed: hex('fe 02 0d 00 00 00 00 00 fe fe 01 c1 00 03 00 43 41 4d'),
  twoFramed: hex('fe 02 0f 00 00 00 00 00 01 00 d1 00 05 00 43 41 4d 20 31 fe 02 1a 00 00 00 00 00 01 00 c8 00 05 00 43 41 4d 20 31 02 00 f0 00 05 00 43 41 4d 20 32'),
};

const packet = (bytes) => {
  const result = parsePacket(bytes);
  assert.ok(result.packet, `refused: ${result.refused}`);
  return result.packet;
};
const display = ({ left = COLOUR.off, text = COLOUR.off, right = COLOUR.off } = {}) => ({ index: 1, left, text, right, brightness: 3, label: null });

describe('TSL 5 packets', () => {
  test('a display message reads back field by field', () => {
    const { screen, displays } = packet(TSL.cam1Red);
    assert.equal(screen, 0);
    assert.deepEqual(displays, [{ index: 1, right: COLOUR.red, text: COLOUR.off, left: COLOUR.red, brightness: 3, label: 'CAM 1' }]);
  });

  test('several displays in one packet, and amber', () => {
    const { displays } = packet(TSL.twoDisplays);
    assert.deepEqual(displays.map((d) => d.index), [1, 2]);
    assert.equal(displays[0].text, COLOUR.green);
    assert.equal(displays[1].left, COLOUR.amber);
    assert.equal(displays[1].label, 'CAM 2');
  });

  test('UTF-16LE text when the flag says so', () => {
    assert.equal(packet(TSL.utf16).displays[0].label, 'Camera ü');
  });

  test('control data carries no label; screen control carries no displays', () => {
    assert.equal(packet(TSL.controlData).displays[0].label, null);
    assert.deepEqual(packet(TSL.screenControl).displays, []);
  });

  test('a packet that is not what it says is refused, not read in part, with its reason', () => {
    const cases = [
      [TSL.overrun, 'overrun'],
      [TSL.oddUtf16, 'utf16'],
      [TSL.cam1Red.slice(0, -1), 'count'],
      [hex('02 00'), 'short'],
      [join(TSL.cam1Red, [0]), 'count'],
      [hex('0f 00 05 00 00 00 01 00 d1 00 05 00 43 41 4d 20 31'), 'version'],
      [hex('07 00 00 00 00 00 01 00 d1'), 'cut'],
    ];
    for (const [bytes, reason] of cases) assert.deepEqual(parsePacket(bytes), { refused: reason });
  });

  test('TSL 3.1 is recognised and refused by name; an 18-byte TSL 5.0 packet is not', () => {
    const tsl31 = join([0x81, 0x30], new TextEncoder().encode('CAM 1           '));
    assert.equal(tsl31.length, 18);
    assert.deepEqual(parsePacket(tsl31), { refused: 'tsl31' });
    const five = hex('10 00 00 00 00 00 01 00 d1 00 06 00 43 41 4d 20 31 32');
    assert.equal(five.length, 18);
    assert.equal(packet(five).displays[0].label, 'CAM 12');
  });

  test('labels lose leading and trailing tabs and spaces only, and keep a byte order mark', () => {
    const label = (text) => {
      const body = new TextEncoder().encode(text);
      const bytes = join([0, 0, 0, 0, 0, 0], [1, 0, 0xd1, 0, body.length, 0], body);
      bytes[0] = bytes.length - 2;
      return packet(bytes).displays[0].label;
    };
    assert.equal(label('\t CAM 1 　'), 'CAM 1');
    assert.equal(label('\nCAM 1'), '\nCAM 1');
    assert.equal(label('﻿CAM'), '﻿CAM');
  });

  test('TCP framing: packets split out, DLE unstuffed, any chunking', () => {
    const stream = join(TSL.twoFramed, TSL.dleInsideFramed);
    for (const chunk of [1, 2, 3, 7, 1000]) {
      const deframer = new Deframer();
      const packets = [];
      for (let offset = 0; offset < stream.length; offset += chunk) packets.push(...deframer.feed(stream.subarray(offset, offset + chunk)));
      assert.deepEqual(packets, [TSL.cam1Red, TSL.twoDisplays, TSL.dleInside], `chunks of ${chunk}`);
    }
    assert.equal(packet(TSL.dleInside).displays[0].index, 0x01fe);
  });

  test('bytes before the first DLE STX, and a broken escape, are dropped', () => {
    const noise = hex('01 02 fe 02 0f fe 33');
    assert.deepEqual(new Deframer().feed(join(noise, TSL.twoFramed)), [TSL.cam1Red, TSL.twoDisplays]);
  });

  test('a frame longer than any TSL 5 packet is dropped, and framing recovers', () => {
    const long = join([0xfe, 0x02, 0xff, 0x1f], new Uint8Array(5000));
    assert.deepEqual(new Deframer().feed(join(long, TSL.twoFramed)), [TSL.cam1Red, TSL.twoDisplays]);
  });
});

describe('TSL 5 mapping and table', () => {
  test('the default: any tally, TSL red lights RED, green GREEN, amber YELLOW', () => {
    const mapping = new Mapping();
    assert.equal(mapping.lamps(display({ left: COLOUR.red })), LAMP_RED);
    assert.equal(mapping.lamps(display({ right: COLOUR.green })), LAMP_GREEN);
    assert.equal(mapping.lamps(display({ text: COLOUR.amber })), LAMP_YELLOW, 'amber is never red');
    // Red and green on two lamps are both lit, not yellow.
    assert.equal(mapping.lamps(display({ left: COLOUR.green, right: COLOUR.red })), LAMP_RED | LAMP_GREEN);
    assert.equal(mapping.lamps(display({ left: COLOUR.red, text: COLOUR.amber })), LAMP_RED | LAMP_YELLOW);
    assert.equal(mapping.lamps(display()), 0);
  });

  test('one chosen tally ignores the others; colours can be swapped; amber is always YELLOW, never RED or GREEN', () => {
    const left = new Mapping({ lamp: 'left' });
    assert.equal(left.lamps(display({ text: COLOUR.red, right: COLOUR.red })), 0);
    assert.equal(left.lamps(display({ left: COLOUR.red })), LAMP_RED);
    const swapped = Mapping.swapped();
    assert.equal(swapped.lamps(display({ left: COLOUR.green })), LAMP_RED);
    assert.equal(swapped.lamps(display({ left: COLOUR.amber })), LAMP_YELLOW);
    assert.equal(swapped.lamps(display({ left: COLOUR.red })), LAMP_GREEN);
    // A mapping that names amber, or one colour twice, is not valid and
    // matches nothing as amber.
    const amber = new Mapping({ red: COLOUR.amber, green: COLOUR.green });
    assert.equal(amber.isValid, false);
    assert.equal(amber.lamps(display({ left: COLOUR.amber })) & LAMP_RED, 0);
    assert.equal(new Mapping({ red: COLOUR.red, green: COLOUR.red }).isValid, false);
    assert.ok(new Mapping().isValid && swapped.isValid);
    assert.throws(() => new Mapping({ lamp: 'middle' }), RangeError);
  });

  test('each display is confirmed on its own: one the sender stops mentioning goes stale while the others stay', () => {
    const table = new TslTable(new Mapping(), 1);
    table.apply(packet(TSL.twoDisplays), 100);
    for (let step = 1; step <= 30; step += 1) table.apply(packet(TSL.cam1Red), 100 * step + 100);
    const at = 3200;
    assert.ok(at - table.confirmations.get(1) < 3000);
    assert.equal(table.lamps.get(1), LAMP_RED);
    assert.ok(at - table.confirmations.get(2) >= 3000, 'display 2 is stale');
    assert.equal(table.confirmations.has(9), false, 'a display never mentioned is unknown, not clear');
    assert.equal(table.names.get(2), 'CAM 2');
  });

  test('a broadcast message reaches every known display and the followed one, and renames none', () => {
    const table = new TslTable(new Mapping(), 5);
    table.apply(packet(TSL.twoDisplays), 100);
    table.apply(packet(TSL.broadcastOff), 200);
    for (const input of [1, 2, 5]) {
      assert.equal(table.lamps.get(input), 0, `display ${input}`);
      assert.equal(table.confirmations.get(input), 200, `display ${input}`);
    }
    assert.equal(table.names.get(1), 'CAM 1');
  });
});

describe('the TSL source the sharer publishes', () => {
  test('inputs 1 to 80 are published with their own confirmation, dark ones included; others are counted', () => {
    const source = new TslSource({ mapping: new Mapping() });
    const outside = join(hex('1a 00 00 00 00 00'), hex('00 00 c1 00 05 00 43 41 4d 20 30'), hex('51 00 c1 00 05 00 43 41 4d 38 31'));
    assert.equal(source.packet(outside, '192.0.2.20', 10).accepted, true);
    source.packet(TSL.twoDisplays, '192.0.2.20', 20);
    source.packet(TSL.cam1Red, '192.0.2.20', 30);
    assert.deepEqual(source.inputs(), [
      { input: 1, lamps: LAMP_RED, confirmedAt: 30 },
      { input: 2, lamps: LAMP_YELLOW, confirmedAt: 20 },
    ]);
    assert.deepEqual(source.names(), [{ input: 1, short: 'CAM 1', long: '' }, { input: 2, short: 'CAM 2', long: '' }]);
    const stats = source.stats(40);
    assert.equal(stats.outside, 2);
    assert.deepEqual([stats.red, stats.green, stats.yellow], [[1], [], [2]]);
  });

  test('names can be withheld', () => {
    const source = new TslSource({ mapping: new Mapping(), names: false });
    source.packet(TSL.twoDisplays, '192.0.2.20', 20);
    assert.deepEqual(source.names(), []);
  });

  test('every sender is named, and a second one is reported', () => {
    const source = new TslSource({ mapping: new Mapping() });
    assert.equal(source.packet(TSL.cam1Red, '192.0.2.31', 0).sender, true);
    assert.equal(source.packet(TSL.cam1Red, '192.0.2.31', 100).sender, false);
    assert.equal(source.packet(TSL.cam1Red, '192.0.2.20', 200).sender, true);
    assert.deepEqual(source.senders(300), ['192.0.2.20', '192.0.2.31']);
    assert.deepEqual(source.senders(10_150), ['192.0.2.20'], 'a sender silent for 10 s no longer counts');
  });

  test('an allow-list refuses other senders, and refusals are counted by sender and reason', () => {
    const source = new TslSource({ mapping: new Mapping(), allowed: new Set(['192.0.2.20']) });
    assert.deepEqual(source.packet(TSL.cam1Red, '192.0.2.99', 0), { accepted: false, reason: 'sender', first: true, count: 1 });
    assert.deepEqual(source.packet(TSL.cam1Red, '192.0.2.99', 1), { accepted: false, reason: 'sender', first: false, count: 2 });
    assert.deepEqual(source.packet(TSL.overrun, '192.0.2.20', 2), { accepted: false, reason: 'overrun', first: true, count: 1 });
    assert.equal(source.packet(TSL.cam1Red, '192.0.2.20', 3).accepted, true);
    assert.equal(source.stats(4).refused, 3);
    assert.equal(source.heardAt, 3);
  });

  test('the longest interval between confirmations of any display is reported over the last minute', () => {
    const source = new TslSource({ mapping: new Mapping() });
    for (const at of [0, 1000, 2000, 4500, 5500]) source.packet(TSL.cam1Red, '192.0.2.20', at);
    assert.equal(source.stats(6000).refreshMaxMs, 2500);
    source.packet(TSL.cam1Red, '192.0.2.20', 70_000);
    source.packet(TSL.cam1Red, '192.0.2.20', 70_500);
    assert.equal(source.stats(71_000).refreshMaxMs, 64_500);
    assert.equal(source.stats(140_000).refreshMaxMs, null);
  });

  test('a discard forgets every confirmation and interval', () => {
    const source = new TslSource({ mapping: new Mapping() });
    source.packet(TSL.cam1Red, '192.0.2.20', 0);
    source.packet(TSL.cam1Red, '192.0.2.20', 500);
    source.discard();
    assert.equal(source.heardAt, null);
    assert.deepEqual(source.inputs(), []);
    assert.equal(source.stats(600).refreshMaxMs, null);
  });
});

describe('the table stays bounded under a hostile sender', () => {
  /** One datagram of display messages, one per entry of `indices`, each with a label of `labelBytes` 'A'. */
  const datagram = (indices, labelBytes = 0) => {
    const bytes = new Uint8Array(6 + indices.length * (6 + labelBytes));
    const view = new DataView(bytes.buffer);
    view.setUint16(0, bytes.length - 2, true);
    indices.forEach((index, n) => {
      const at = 6 + n * (6 + labelBytes);
      view.setUint16(at, index, true);
      view.setUint16(at + 2, 0x01, true);
      view.setUint16(at + 4, labelBytes, true);
      bytes.fill(0x41, at + 6, at + 6 + labelBytes);
    });
    return bytes;
  };

  test('only displays 1 to 80 are kept; a broadcast after naming every index finishes at once', () => {
    const source = new TslSource({ mapping: new Mapping() });
    // Seven datagrams of 10 900 messages, each below the 65 507 byte UDP limit, name indices 0 to 65 534.
    for (let first = 0; first < 0xffff; first += 10_900) {
      const indices = Array.from({ length: Math.min(10_900, 0xffff - first) }, (_, n) => first + n);
      assert.equal(source.packet(datagram(indices), '192.0.2.66', 1000).accepted, true);
    }
    assert.equal(source.stats(1000).inputs, MAX_INPUT);
    assert.equal(source.stats(1000).outside, 0xffff - MAX_INPUT);
    const started = performance.now();
    // 10 900 broadcast messages: each used to walk all 65 535 kept displays.
    source.packet(datagram(Array(10_900).fill(0xffff)), '192.0.2.66', 1001);
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 1000, `a full broadcast datagram took ${elapsedMs.toFixed(0)} ms`);
    assert.equal(source.inputs().length, MAX_INPUT);
    assert.ok(source.inputs().every((e) => e.confirmedAt === 1001));
  });

  test('the table holds at most 80 displays, 80 names and 32 bytes of each label', () => {
    const table = new TslTable(new Mapping());
    for (let n = 0; n < 200; n += 1) {
      table.apply(packet(datagram([0, 81 + n, 65_000 + n, 1 + (n % MAX_INPUT)], 60_000 / 4)), 100 + n);
    }
    assert.ok(table.lamps.size <= MAX_INPUT);
    assert.ok(table.confirmations.size <= MAX_INPUT);
    assert.ok(table.names.size <= MAX_INPUT);
    for (const [index, label] of table.names) {
      assert.ok(index >= 1 && index <= MAX_INPUT, `display ${index}`);
      assert.equal(new TextEncoder().encode(label).length, SHORT_NAME_BYTES);
    }
  });

  test('a label is cut on a character boundary', () => {
    const table = new TslTable(new Mapping());
    const label = new TextEncoder().encode('\u00fc'.repeat(20));
    const bytes = join(hex('00 00 00 00 00 00'), hex('01 00 c1 00'), Uint8Array.of(label.length, 0), label);
    new DataView(bytes.buffer).setUint16(0, bytes.length - 2, true);
    table.apply(packet(bytes), 1);
    assert.equal(table.names.get(1), '\u00fc'.repeat(16));
  });
});

describe('the source reports ages as the viewers compute them', () => {
  test('a confirmation 2.1 s old is stale under a 1.05 s pad, and not listed under RED', () => {
    const source = new TslSource({ mapping: new Mapping() });
    const bytes = join(hex('00 00 00 00 00 00'), hex('01 00 01 00 00 00'));
    new DataView(bytes.buffer).setUint16(0, bytes.length - 2, true);
    assert.equal(source.packet(bytes, '192.0.2.20', 0).accepted, true);
    assert.deepEqual(source.stats(2100, 0).red, [1]);
    assert.equal(source.stats(2100, 0).stale, 0);
    assert.deepEqual(source.stats(2100, 1050).red, []);
    assert.equal(source.stats(2100, 1050).stale, 1);
    assert.equal(source.stats(2100, 1050).packetAgeMs, 3150);
  });
});
