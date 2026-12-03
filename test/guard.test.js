// The delay guard: the fixture timelines replayed from the committed JSON,
// and a randomised run against a network that does everything it can.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { fromHex, toHex } from '../protocol/bytes.js';
import { FRESHNESS_MS } from '../protocol/constants.js';
import { roomIdFor } from '../protocol/crypto.js';
import { Publisher, Viewer } from '../protocol/guard.js';

const read = async (name) => JSON.parse(await readFile(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));
const vectors = await read('vectors.json');
const timelines = await read('guard-scenarios.json');

for (const timeline of timelines) {
  test(`scenario: ${timeline.name}`, async () => {
    const viewer = new Viewer({ roomSecret: fromHex(vectors.roomSecret), roomId: fromHex(vectors.roomId), startedMs: timeline.startedMs });
    for (const step of timeline.steps) {
      if (step.do === 'challenge') assert.equal(toHex(viewer.challenge(step.at, fromHex(step.nonce))), step.message);
      else if (step.do === 'receive') assert.deepEqual(await viewer.receive(fromHex(step.message), () => step.at), step.expect, `at ${step.at}`);
      else if (step.do === 'presence') viewer.publisherPresence(step.present);
      else assert.deepEqual(viewer.state(step.input, step.at), step.expect, `at ${step.at}, input ${step.input}`);
    }
  });
}

/** A small seeded generator, so a failure can be run again. */
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Real time runs in milliseconds. Each device's clock has its own origin and
 * a rate error of up to 100 ppm. Messages are delayed (now and then for many
 * seconds), lost, duplicated, reordered and recorded for later; the publisher
 * restarts. Whenever the viewer claims to know a state, the source must
 * really have confirmed exactly that within the last three real seconds.
 */
async function adversarialRun(seed, { seconds, stallChance }) {
  const rnd = random(seed);
  const roomSecret = fromHex(vectors.roomSecret);
  const roomId = await roomIdFor(fromHex(vectors.publisherToken));
  const viewerRate = 1 + (rnd() * 2 - 1) * 1e-4;
  const publisherRate = 1 + (rnd() * 2 - 1) * 1e-4;
  const viewerClock = (t) => Math.floor(7_000 + t * viewerRate);
  const publisherClock = (t) => 900_000_000 + t * publisherRate;
  const viewer = new Viewer({ roomSecret, roomId, startedMs: viewerClock(0) });

  const queue = [];
  const recorded = [];
  const confirmations = [];
  const delay = () => (rnd() < stallChance ? 1000 + rnd() * 20_000 : 20 + rnd() * rnd() * 600);
  const post = (at, to, message) => {
    if (rnd() < 0.03) return;
    queue.push({ at: at + delay(), to, message });
    if (rnd() < 0.03) queue.push({ at: at + delay(), to, message });
  };

  let publisher = null;
  let epochs = 0;
  const start = async (t) => {
    epochs += 1;
    publisher = await Publisher.create({ roomSecret, roomId, epoch: new Uint8Array(16).fill(epochs), startedMs: publisherClock(t) });
  };
  await start(0);

  let lamps = 1;
  let confirmed = null;
  let nextFrame = 0;
  let known = 0;
  let lit = 0;
  let challenges = 0;
  for (let t = 0; t < seconds * 1000; t += 10) {
    if (rnd() < 0.004) lamps = Math.floor(rnd() * 8);
    // The source confirms often, with the odd silence.
    if (rnd() < 0.05 && Math.floor(t / 7000) % 9 !== 4) {
      confirmed = { at: t, lamps };
      confirmations.push(confirmed);
    }
    if (rnd() < 0.0002) await start(t);
    if (viewer.challengeDue(viewerClock(t))) {
      const nonce = Uint8Array.from({ length: 16 }, () => Math.floor(rnd() * 256));
      post(t, 'publisher', viewer.challenge(viewerClock(t), nonce));
      challenges += 1;
    }
    if (confirmed && (t >= nextFrame || publisher.pendingEchoes > 0)) {
      const at = publisherClock(confirmed.at);
      const message = await publisher.state(
        { link: true, confirmedAtMs: at, entries: [{ input: 1, lamps: confirmed.lamps, confirmedAtMs: at }] },
        () => publisherClock(t),
      );
      post(t, 'viewer', message);
      if (rnd() < 0.01) recorded.push(message);
      nextFrame = t + 1000;
    }
    if (recorded.length && rnd() < 0.002) queue.push({ at: t, to: 'viewer', message: recorded[Math.floor(rnd() * recorded.length)] });
    for (let i = 0; i < queue.length; ) {
      if (queue[i].at > t) {
        i += 1;
        continue;
      }
      const [{ to, message }] = queue.splice(i, 1);
      if (to === 'publisher') publisher.receive(message);
      else await viewer.receive(message, () => viewerClock(t));
    }
    const shown = viewer.state(1, viewerClock(t));
    if (shown.kind === 'lit' || shown.kind === 'clear') {
      known += 1;
      if (shown.lamps & 1) lit += 1;
      const justified = confirmations.some((c) => c.lamps === shown.lamps && c.at <= t && t - c.at < FRESHNESS_MS);
      assert.ok(justified, `seed ${seed}, t ${t} ms: showed lamps ${shown.lamps} without a confirmation under 3 s old`);
    }
  }
  return { known: known / (seconds * 100), lit, epochs, challenges };
}

test('no state is ever shown without a source confirmation under three seconds old', async (t) => {
  let known = 0;
  let lit = 0;
  for (let seed = 1; seed <= 12; seed += 1) {
    const result = await adversarialRun(seed, { seconds: 300, stallChance: 0.08 });
    assert.ok(result.lit > 0, `seed ${seed} never showed red, so it proved nothing`);
    known += result.known / 12;
    lit += result.lit;
  }
  t.diagnostic(`known ${(known * 100).toFixed(1)} % of the time on the bad network; ${lit} instants of red checked`);
});

test('on a good network the state is known almost all the time', async (t) => {
  const result = await adversarialRun(99, { seconds: 300, stallChance: 0 });
  t.diagnostic(`known ${(result.known * 100).toFixed(1)} % of the time on the good network`);
  // The source in this run is silent for one stretch in nine.
  assert.ok(result.known > 0.8, `known ${(result.known * 100).toFixed(1)} %`);
  // The quota figures assume a viewer asks about twice a minute.
  t.diagnostic(`${result.challenges} challenges in 300 s, ${result.epochs} publishing sessions`);
  assert.ok(result.challenges < 40, `${result.challenges} challenges`);
});
