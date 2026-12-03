// Writes fixtures/vectors.json (keys, byte layouts, sealed messages) and
// fixtures/guard-scenarios.json (behaviour). Everything is fixed input, so
// the output is the same on every run; a change in it is a change of
// protocol. Run with `npm run fixtures`.

import { writeFile } from 'node:fs/promises';

import { toBase64Url, toHex } from '../protocol/bytes.js';
import { TYPE_NAMES, TYPE_STATE } from '../protocol/constants.js';
import { encodeChallenge, encodeHeader, encodeJoinLink, encodeNames, encodeState } from '../protocol/codec.js';
import { frameKey, frameKeyBytes, roomIdFor, seal, sha256, viewTokenFor } from '../protocol/crypto.js';
import { epochOf, nonceOf, PUBLISHER_TOKEN, ROOM_SECRET, scenarios } from './scenarios.mjs';

export async function vectors() {
  const roomId = await roomIdFor(PUBLISHER_TOKEN);
  const viewToken = await viewTokenFor(ROOM_SECRET, roomId);
  const epoch = epochOf(1);
  const key = await frameKey(ROOM_SECRET, roomId, epoch);

  const sealed = async (name, type, sequence, fields, encode) => {
    const header = encodeHeader({ type, epoch, sequence });
    const plaintext = encode(fields);
    const printable = { ...fields };
    if (printable.echoes) printable.echoes = printable.echoes.map(toHex);
    return {
      name, type, sequence, fields: printable, header: toHex(header), plaintext: toHex(plaintext),
      message: toHex(await seal(key, roomId, header, plaintext)),
    };
  };

  const base = { demo: false, sourceKind: 2, namesRevision: 1, echoes: [] };
  return {
    protocol: 1,
    publisherToken: toHex(PUBLISHER_TOKEN),
    roomSecret: toHex(ROOM_SECRET),
    roomId: toHex(roomId),
    viewToken: toHex(viewToken),
    viewHash: toHex(await sha256(viewToken)),
    publisherAuthorization: `Bearer ${toBase64Url(PUBLISHER_TOKEN)}`,
    viewerAuthorization: `Bearer ${toBase64Url(viewToken)}`,
    viewHeader: toBase64Url(await sha256(viewToken)),
    roomPath: `/v1/rooms/${toBase64Url(roomId)}`,
    joinLink: encodeJoinLink({ host: 'tally.thast.live', roomId, roomSecret: ROOM_SECRET }),
    epoch: toHex(epoch),
    frameKey: toHex(await frameKeyBytes(ROOM_SECRET, roomId, epoch)),
    challenge: { nonce: toHex(nonceOf(1)), wantsNames: true, message: toHex(encodeChallenge({ nonce: nonceOf(1), wantsNames: true })) },
    frames: [
      await sealed('table', TYPE_STATE, 0, {
        ...base, stampMs: 1000, link: true, perInput: false, tableAgeMs: 120, echoes: [nonceOf(1)],
        entries: [{ input: 1, lamps: 1, ageMs: 120 }, { input: 2, lamps: 2, ageMs: 120 }, { input: 80, lamps: 7, ageMs: 120 }],
      }, encodeState),
      await sealed('per-input', TYPE_STATE, 1, {
        ...base, stampMs: 2000, link: true, perInput: true, sourceKind: 1, tableAgeMs: 40,
        entries: [{ input: 3, lamps: 4, ageMs: 40 }, { input: 4, lamps: 0, ageMs: 65535 }],
      }, encodeState),
      await sealed('demo-link-down', TYPE_STATE, 2, {
        ...base, stampMs: 3000, link: false, demo: true, perInput: false, sourceKind: 4, tableAgeMs: 65535, entries: [],
      }, encodeState),
      await sealed('names', TYPE_NAMES, 3, {
        stampMs: 3001, namesRevision: 1,
        names: [{ input: 1, short: 'CAM1', long: 'Camera 1' }, { input: 2, short: 'CRANE', long: 'Crane Zürich' }],
      }, encodeNames),
    ],
  };
}

export const render = (value) => `${JSON.stringify(value, null, 1)}\n`;

if (import.meta.filename === process.argv[1]) {
  await writeFile(new URL('../fixtures/vectors.json', import.meta.url), render(await vectors()));
  await writeFile(new URL('../fixtures/guard-scenarios.json', import.meta.url), render(await scenarios()));
}
