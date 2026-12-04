// TSL UMD 5.0 from bytes, for the headless sharer: packets, framing, the lamp
// mapping and the table that confirms each display on its own. The vectors
// are the app's own (TSLTests.swift, `TSLFixture`), assembled field by field
// from the protocol layout, not captured from a sender; the UTF-16 one
// carries a different label.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { LAMP_GREEN, LAMP_RED, LAMP_YELLOW } from '../protocol/constants.js';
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
