// Byte layouts, keys and links, against the fixtures the Swift side reuses.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { fromBase64Url, fromHex, toBase64Url, toHex, utf8 } from '../protocol/bytes.js';
import { MAX_FRAME_BYTES, TYPE_NAMES } from '../protocol/constants.js';
import {
  decodeChallenge, decodeHeader, decodeJoinLink, decodeNames, decodeState, encodeJoinLink, encodeNames, encodeState, truncateUtf8,
} from '../protocol/codec.js';
import { frameKey, open, roomIdFor, viewTokenFor } from '../protocol/crypto.js';
import { render, vectors } from '../tools/make-fixtures.mjs';
import { scenarios } from '../tools/scenarios.mjs';

const read = (name) => readFile(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const fixture = JSON.parse(await read('vectors.json'));

test('the committed fixtures are what the code produces', async () => {
  assert.equal(await read('vectors.json'), render(await vectors()));
  assert.equal(await read('guard-scenarios.json'), render(await scenarios()));
});

test('room id and view token derive from their secrets', async () => {
  const roomId = await roomIdFor(fromHex(fixture.publisherToken));
  assert.equal(toHex(roomId), fixture.roomId);
  assert.equal(toHex(await viewTokenFor(fromHex(fixture.roomSecret), roomId)), fixture.viewToken);
});

test('every sealed fixture opens to its plaintext and decodes to its fields', async () => {
  const roomId = fromHex(fixture.roomId);
  const key = await frameKey(fromHex(fixture.roomSecret), roomId, fromHex(fixture.epoch));
  for (const frame of fixture.frames) {
    const message = fromHex(frame.message);
    assert.equal(decodeHeader(message).sequence, frame.sequence, frame.name);
    const plaintext = await open(key, roomId, message);
    assert.equal(toHex(plaintext), frame.plaintext, frame.name);
    const body = frame.type === TYPE_NAMES ? decodeNames(plaintext) : decodeState(plaintext);
    if (body.echoes) body.echoes = body.echoes.map(toHex);
    assert.deepEqual(body, frame.fields, frame.name);
  }
});

test('a frame is bound to its room, its header and its key', async () => {
  const roomId = fromHex(fixture.roomId);
  const secret = fromHex(fixture.roomSecret);
  const key = await frameKey(secret, roomId, fromHex(fixture.epoch));
  const message = fromHex(fixture.frames[0].message);
  const otherRoom = roomId.slice();
  otherRoom[0] ^= 1;
  assert.equal(await open(key, otherRoom, message), null);
  for (let i = 0; i < message.length; i += 1) {
    const changed = message.slice();
    changed[i] ^= 0x80;
    assert.equal(await open(key, roomId, changed), null, `byte ${i}`);
  }
  const wrongKey = await frameKey(secret, roomId, new Uint8Array(16));
  assert.equal(await open(wrongKey, roomId, message), null);
});

test('the decoders reject what they cannot account for', () => {
  const good = fromHex(fixture.frames[0].plaintext);
  assert.throws(() => decodeState(good.slice(0, -1)));
  assert.throws(() => decodeState(Uint8Array.of(...good, 0)));
  const reserved = good.slice();
  reserved[8] |= 0x80;
  assert.throws(() => decodeState(reserved));
  const state = { stampMs: 1, link: true, perInput: false, sourceKind: 0, tableAgeMs: 0, namesRevision: 0, echoes: [] };
  for (const entries of [
    [{ input: 0, lamps: 1 }],
    [{ input: 81, lamps: 1 }],
    [{ input: 2, lamps: 1 }, { input: 2, lamps: 0 }],
    [{ input: 3, lamps: 1 }, { input: 2, lamps: 0 }],
    [{ input: 1, lamps: 8 }],
  ]) {
    assert.throws(() => decodeState(encodeState({ ...state, entries })), JSON.stringify(entries));
  }
  assert.equal(decodeChallenge(fromHex(fixture.challenge.message).slice(1)), null);
});

test('the largest messages fit the relay limit', () => {
  const names = Array.from({ length: 80 }, (_, i) => ({ input: i + 1, short: 'x'.repeat(99), long: 'y'.repeat(99) }));
  assert.ok(encodeNames({ stampMs: 0, namesRevision: 1, names }).length + 42 <= MAX_FRAME_BYTES);
});

test('names are cut at a character, never inside one', () => {
  assert.equal(truncateUtf8('üüü', 5), 'üü');
  assert.equal(utf8(truncateUtf8('a😀b', 4)).length, 1);
});

test('a join link round-trips in both forms and refuses the rest', () => {
  const parsed = decodeJoinLink(fixture.joinLink);
  assert.equal(parsed.host, 'tally.thast.live');
  assert.equal(encodeJoinLink(parsed), fixture.joinLink);
  const custom = fixture.joinLink.replace('https://tally.thast.live/j', 'thasttally://join/relay.example.org');
  assert.equal(decodeJoinLink(custom).host, 'relay.example.org');
  for (const bad of [
    fixture.joinLink.replace('https:', 'http:'),
    fixture.joinLink.replace('#1.', '#2.'),
    fixture.joinLink.replace('tally.thast.live', 'user@evil.example'),
    fixture.joinLink.replace('tally.thast.live', 'localhost'),
    fixture.joinLink.slice(0, -1),
    'https://tally.thast.live/j',
  ]) {
    assert.equal(decodeJoinLink(bad), null, bad);
  }
});

test('base64url accepts only the canonical spelling', () => {
  const bytes = new Uint8Array(16).fill(255);
  const text = toBase64Url(bytes);
  assert.deepEqual(fromBase64Url(text, 16), bytes);
  assert.equal(fromBase64Url(`${text.slice(0, -1)}x`, 16), null);
  assert.equal(fromBase64Url(`${text}==`, 16), null);
});
