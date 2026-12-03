// The behaviour of the delay guard as timelines: what a viewer is given, at
// what time on its own clock, and what it may show. `npm run fixtures` writes
// them to fixtures/guard-scenarios.json, which both this package's tests and
// the Swift ones replay.

import { toHex } from '../protocol/bytes.js';
import { encodeChallenge } from '../protocol/codec.js';
import { roomIdFor } from '../protocol/crypto.js';
import { Publisher, Viewer } from '../protocol/guard.js';

export const PUBLISHER_TOKEN = Uint8Array.from({ length: 32 }, (_, i) => i);
export const ROOM_SECRET = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
export const epochOf = (n) => Uint8Array.from({ length: 16 }, (_, i) => (n * 16 + i) & 0xff);
export const nonceOf = (n) => Uint8Array.from({ length: 16 }, (_, i) => (n * 31 + i * 7 + 1) & 0xff);

/** The publisher's clock reads this much more than the viewer's. */
const SKEW = 5_000_000;
/** When the viewer's source started, a little before the first step. */
const STARTED = -500;
const RED = { kind: 'lit', lamps: 1 };
const CLEAR = { kind: 'clear', lamps: 0 };
const CONNECTING = { kind: 'connecting', lamps: 0 };
const noLink = (reason) => ({ kind: 'noLink', lamps: 0, reason });

class Script {
  steps = [];
  #nonces = 0;

  static async create(name, why) {
    const script = new Script();
    script.name = name;
    script.why = why;
    script.roomId = await roomIdFor(PUBLISHER_TOKEN);
    script.viewer = new Viewer({ roomSecret: ROOM_SECRET, roomId: script.roomId, startedMs: STARTED });
    return script;
  }

  publisher(epoch = 1, startedAtViewerMs = 0) {
    return Publisher.create({ roomSecret: ROOM_SECRET, roomId: this.roomId, epoch: epochOf(epoch), startedMs: startedAtViewerMs + SKEW });
  }

  challenge(at) {
    const nonce = nonceOf((this.#nonces += 1));
    const message = this.viewer.challenge(at, nonce);
    this.steps.push({ at, do: 'challenge', nonce: toHex(nonce), message: toHex(message) });
    return message;
  }

  /** A frame sealed at viewer time `at`, whenever it is delivered. */
  frame(publisher, at, { red = [1], confirmedAgo = 100, link = true, perInput = false, entries } = {}) {
    const confirmedAtMs = at + SKEW - confirmedAgo;
    return publisher.state(
      {
        link, perInput, sourceKind: perInput ? 1 : 2, confirmedAtMs, namesRevision: 0,
        entries: entries
          ? entries.map((e) => ({ input: e.input, lamps: e.lamps, confirmedAtMs: at + SKEW - e.confirmedAgo }))
          : red.map((input) => ({ input, lamps: 1, confirmedAtMs })),
      },
      () => at + SKEW,
    );
  }

  async receive(at, message, expected) {
    const result = await this.viewer.receive(message, () => at);
    this.steps.push({ at, do: 'receive', message: toHex(message), expect: result });
    if (expected && result.reason !== expected) throw new Error(`${this.name} at ${at}: ${result.reason}, expected ${expected}`);
  }

  presence(at, present) {
    this.viewer.publisherPresence(present);
    this.steps.push({ at, do: 'presence', present });
  }

  /** Records what must show, and fails the generation if it does not. */
  shows(at, expected, input = 1) {
    const actual = this.viewer.state(input, at);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`${this.name} at ${at}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
    }
    this.steps.push({ at, do: 'state', input, expect: expected });
  }

  /** Join: challenge at `at`, answered after `up` ms, delivered after `down` more. */
  async join(publisher, at = 100, up = 80, down = 80, options = {}) {
    publisher.receive(this.challenge(at));
    await this.receive(at + up + down, await this.frame(publisher, at + up, options), 'state');
  }

  done() {
    return { name: this.name, why: this.why, startedMs: STARTED, steps: this.steps };
  }
}

export async function scenarios() {
  const all = [];
  let s;
  let p;

  s = await Script.create('join', 'No colour before a challenge is answered; then red until three seconds after the source confirmed it.');
  p = await s.publisher();
  s.shows(0, CONNECTING);
  await s.receive(90, await s.frame(p, 50), 'unanchored');
  s.shows(100, CONNECTING);
  await s.join(p, 100);
  s.shows(260, RED);
  s.shows(260, CLEAR, 2);
  await s.receive(1260, await s.frame(p, 1180, { red: [2] }), 'state');
  s.shows(1270, CLEAR, 1);
  s.shows(1270, RED, 2);
  s.shows(3900, RED, 2);
  s.shows(4200, noLink('stale'), 2);
  all.push(s.done());

  s = await Script.create('queued-burst', 'Frames held in a queue arrive together, long after they were sealed. None may light anything.');
  p = await s.publisher();
  await s.join(p);
  const held = [];
  for (let t = 1000; t <= 5000; t += 1000) held.push(await s.frame(p, t));
  s.shows(5000, noLink('stale'));
  for (const [i, message] of held.entries()) {
    await s.receive(12_000 + i, message, 'state');
    s.shows(12_000 + i, noLink('stale'));
  }
  all.push(s.done());

  s = await Script.create('slow-from-the-start', 'Every frame is four seconds late from the first. A least-delay filter would call them fresh; the guard does not.');
  p = await s.publisher();
  p.receive(s.challenge(100));
  for (let t = 200; t <= 3200; t += 1000) {
    await s.receive(t + 4000, await s.frame(p, t), 'state');
    s.shows(t + 4000, t + 4000 < 3000 ? CONNECTING : noLink('stale'));
  }
  all.push(s.done());

  s = await Script.create('loose-anchor', 'A challenge delayed on the way up gives a loose bound: grey until a quicker one tightens it.');
  p = await s.publisher();
  const slow = s.challenge(100);
  p.receive(slow);
  await s.receive(5180, await s.frame(p, 5100), 'state');
  s.shows(5180, noLink('stale'));
  await s.join(p, 6200);
  s.shows(6360, RED);
  all.push(s.done());

  s = await Script.create('replay-and-reorder', 'A frame seen before, or older than one already taken, changes nothing.');
  p = await s.publisher();
  await s.join(p);
  const first = await s.frame(p, 500, { red: [1] });
  const second = await s.frame(p, 600, { red: [2] });
  await s.receive(700, second, 'state');
  await s.receive(710, first, 'replay');
  await s.receive(720, second, 'replay');
  s.shows(730, RED, 2);
  s.shows(730, CLEAR, 1);
  all.push(s.done());

  s = await Script.create('recorded-session', 'A recording of an earlier session answers none of this viewer\'s challenges and is never taken up.');
  p = await s.publisher(1);
  const old = await s.publisher(2);
  // Another viewer's challenge, answered in an earlier session.
  old.receive(encodeChallenge({ nonce: nonceOf(200) }));
  const recording = await s.frame(old, 100);
  s.challenge(100);
  await s.receive(400, recording, 'unanchored');
  s.shows(400, CONNECTING);
  s.shows(3100, noLink('noData'));
  await s.join(p, 3200);
  s.shows(3360, RED);
  await s.receive(3400, recording, 'unanchored');
  s.shows(3400, RED);
  all.push(s.done());

  s = await Script.create('new-session', 'A restarted publisher is believed only once it answers a challenge; the old colour ages out meanwhile.');
  p = await s.publisher(1);
  await s.join(p);
  const restarted = await s.publisher(3, 2000);
  await s.receive(2100, await s.frame(restarted, 2050, { red: [4] }), 'unanchored');
  s.shows(2100, RED, 1);
  s.shows(3100, noLink('stale'), 1);
  await s.join(restarted, 3200, 80, 80, { red: [4] });
  s.shows(3360, RED, 4);
  s.shows(3360, CLEAR, 1);
  all.push(s.done());

  s = await Script.create('old-confirmation', 'The age counts from when the source confirmed the table, not from when the frame was sealed.');
  p = await s.publisher();
  await s.join(p, 5000, 80, 80, { confirmedAgo: 2700 });
  s.shows(5160, RED);
  s.shows(5300, noLink('stale'));
  await s.receive(6200, await s.frame(p, 6100, { confirmedAgo: 3000 }), 'state');
  s.shows(6200, noLink('stale'));
  all.push(s.done());

  s = await Script.create('per-input', 'TSL confirms display by display: one display\'s silence greys it alone.');
  p = await s.publisher();
  const entries = [{ input: 1, lamps: 1, confirmedAgo: 100 }, { input: 2, lamps: 6, confirmedAgo: 2900 }];
  await s.join(p, 5000, 80, 80, { perInput: true, entries });
  s.shows(5160, RED, 1);
  s.shows(5300, noLink('stale'), 2);
  s.shows(5300, noLink('noData'), 3);
  all.push(s.done());

  s = await Script.create('source-lost', 'The publisher says its source link is down: grey, whatever the lamps say.');
  p = await s.publisher();
  await s.join(p);
  await s.receive(1000, await s.frame(p, 950, { link: false }), 'state');
  s.shows(1000, noLink('linkDown'));
  all.push(s.done());

  s = await Script.create('publisher-gone', 'The relay reports the publisher gone: grey at once, and a later frame alone brings it back only if fresh.');
  p = await s.publisher();
  await s.join(p);
  s.presence(300, false);
  s.shows(300, noLink('publisherAbsent'));
  s.presence(900, true);
  s.shows(900, CONNECTING);
  await s.join(p, 1000);
  s.shows(1160, RED);
  all.push(s.done());

  s = await Script.create('anchor-expiry', 'An answer older than two minutes no longer bounds anything.');
  p = await s.publisher();
  await s.join(p);
  await s.receive(119_000, await s.frame(p, 118_900), 'state');
  s.shows(119_000, RED);
  await s.receive(121_000, await s.frame(p, 120_900), 'unanchored');
  await s.join(p, 121_100);
  s.shows(121_260, RED);
  all.push(s.done());

  s = await Script.create('damaged', 'A frame with one bit changed does not authenticate.');
  p = await s.publisher();
  await s.join(p);
  const damaged = await s.frame(p, 1000, { red: [2] });
  damaged[damaged.length - 20] ^= 1;
  await s.receive(1100, damaged, 'authentication');
  s.shows(1100, RED, 1);
  all.push(s.done());

  return all;
}
