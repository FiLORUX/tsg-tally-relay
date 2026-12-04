// The sharer's connection to the relay, with fake sockets and a fake clock:
// which refusals are final, backoff, the pong deadline, and close codes that
// count only on the socket they arrive on.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, test } from 'node:test';

import { toBase64Url } from '../protocol/bytes.js';
import { derive, makeCode } from '../share/code.js';
import { classify, RelayLink, Revoker, viewersOf } from '../share/link.js';

/** Timers on a clock the test moves. */
function clock() {
  let now = 0;
  let id = 0;
  const due = new Map();
  return {
    now: () => now,
    timers: {
      setTimeout: (fn, ms) => {
        id += 1;
        due.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout: (handle) => due.delete(handle),
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...due.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await new Promise((resolve) => setImmediate(resolve));
      }
      now = end;
    },
  };
}

/** A socket the test drives. Unlike ws.js it keeps its listeners after destroy, so the link's own scoping is what is tested. */
class FakeSocket extends EventEmitter {
  sent = [];
  pings = 0;
  destroyed = false;
  closedWith = null;
  isOpen = true;
  oldestPendingMs = null;

  constructor(request) {
    super();
    this.request = request;
  }

  send(data) {
    this.sent.push(data);
    return Promise.resolve();
  }

  /** Answered at once, as the relay's edge does, unless the test silences the socket. */
  ping() {
    this.pings += 1;
    if (!this.silent) setImmediate(() => this.emit('pong'));
    return Promise.resolve();
  }

  close(code) {
    this.closedWith = code;
    this.isOpen = false;
    setImmediate(() => this.emit('close', { code }));
  }

  destroy() {
    this.destroyed = true;
    this.isOpen = false;
  }
}

function fakeEngine() {
  return {
    log: [],
    attach(socket, n) { this.log.push(['attach', n]); },
    detach() { this.log.push(['detach']); },
    setViewers(n) { this.log.push(['viewers', n]); },
    challenge() { this.log.push(['challenge']); },
    async stop() { this.log.push(['stop']); return true; },
  };
}

async function setup() {
  const c = clock();
  const sockets = [];
  const engine = fakeEngine();
  const outcomes = { final: [], fault: [], accepted: 0 };
  const link = new RelayLink({
    engine,
    connect: (request) => {
      const socket = new FakeSocket(request);
      sockets.push(socket);
      return socket;
    },
    timers: c.timers,
    now: c.now,
    on: { final: (v) => outcomes.final.push(v), fault: (t) => outcomes.fault.push(t), accepted: () => (outcomes.accepted += 1) },
  });
  const code = makeCode('tally.thast.live');
  const derived = await derive(code);
  return { c, sockets, engine, outcomes, link, code, derived };
}

const accept = (socket, n = 0) => socket.emit('text', JSON.stringify({ t: 'viewers', n }));

describe('what ends a share', () => {
  test('final: taken over, revoked, refused; retried: the relay\'s limits and everything else', () => {
    assert.equal(classify({ code: 4409 }).final, 'taken-over');
    assert.equal(classify({ code: 4410 }).final, 'revoked');
    assert.equal(classify({ status: 410 }).final, 'revoked');
    for (const r of [{ status: 400 }, { status: 401 }, { status: 403 }, { code: 4403 }]) assert.equal(classify(r).final, 'refused', JSON.stringify(r));
    for (const r of [{ status: 429 }, { code: 4429 }, { code: 4400 }]) assert.deepEqual([classify(r).final, classify(r).refused], [undefined, true]);
    for (const r of [{ code: 1006 }, { error: 'ECONNREFUSED' }, { status: 502 }, { status: 301 }, { status: 426 }]) {
      const v = classify(r);
      assert.equal(v.final, undefined, JSON.stringify(r));
      assert.equal(v.refused, undefined, JSON.stringify(r));
    }
    assert.deepEqual(classify({ status: 301 }), { detail: 'HTTP 301' });
    assert.deepEqual(classify({ error: 'ENOTFOUND' }), { detail: 'ENOTFOUND' });
  });

  test('only {"t":"viewers","n":N} counts; other text is ignored', () => {
    assert.equal(viewersOf('{"t":"viewers","n":4}'), 4);
    assert.equal(viewersOf('{"t":"viewers","n":0,"x":1}'), 0);
    for (const text of ['{"t":"viewers","n":-1}', '{"t":"viewers","n":1.5}', '{"t":"publisher","on":true}', 'nonsense', '{"t":"viewers"}']) {
      assert.equal(viewersOf(text), null, text);
    }
  });
});

describe('the publisher socket', () => {
  test('connects with the publisher token and the view hash in headers, never in the path', async () => {
    const { sockets, link, code, derived } = await setup();
    link.use(code, derived);
    const { request } = sockets[0];
    assert.equal(request.path, `/v1/rooms/${toBase64Url(derived.roomId)}/publish`);
    assert.equal(request.headers.Authorization, `Bearer ${toBase64Url(code.publisherToken)}`);
    assert.equal(request.headers['X-Tally-View'], toBase64Url(derived.viewHash));
    assert.ok(!request.path.includes(toBase64Url(code.publisherToken)));
  });

  test('is accepted on the relay\'s first viewers message only; challenges before it are ignored', async () => {
    const { sockets, link, engine, code, derived, outcomes } = await setup();
    link.use(code, derived);
    sockets[0].emit('binary', new Uint8Array(19));
    accept(sockets[0], 2);
    accept(sockets[0], 3);
    sockets[0].emit('binary', new Uint8Array(19));
    assert.deepEqual(engine.log, [['attach', 2], ['viewers', 3], ['challenge']]);
    assert.equal(outcomes.accepted, 1);
  });

  test('backs off from 0.5 s to 10 s, and starts again only after a socket stayed up for 10 s', async () => {
    const { c, sockets, link, code, derived } = await setup();
    link.use(code, derived);
    const waits = [];
    for (let i = 0; i < 7; i += 1) {
      const socket = sockets.at(-1);
      // Accepted, then lost within a second: a viewers message alone does not reset.
      accept(socket);
      await c.advance(500);
      socket.emit('close', { code: 1006 });
      waits.push(link.status.retryInMs);
      await c.advance(link.status.retryInMs);
    }
    assert.deepEqual(waits, [500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
    accept(sockets.at(-1));
    await c.advance(10_000);
    sockets.at(-1).emit('close', { code: 1006 });
    assert.equal(link.status.retryInMs, 500);
  });

  test('three closes for a malformed message in a row end the sharer as a fault, not a loop', async () => {
    const { c, sockets, link, code, derived, outcomes } = await setup();
    link.use(code, derived);
    for (let i = 0; i < 3; i += 1) {
      accept(sockets.at(-1));
      sockets.at(-1).emit('close', { code: 4400 });
      await c.advance(20_000);
    }
    assert.equal(outcomes.fault.length, 1);
    assert.equal(sockets.length, 3, 'no fourth attempt');
  });

  test('no pong within 5 s: the socket is destroyed and replaced; a 4409 it gets later ends nothing', async () => {
    const { c, sockets, link, code, derived, outcomes } = await setup();
    link.use(code, derived);
    accept(sockets[0]);
    await c.advance(5000);
    assert.equal(sockets[0].pings, 1);
    await c.advance(5000);
    assert.equal(sockets[0].pings, 2, 'a ping every 5 s');
    assert.ok(link.status.noReplyMs === undefined);
    // The uplink dies: pings go unanswered from here.
    sockets[0].silent = true;
    await c.advance(5000);
    assert.equal(sockets[0].pings, 3);
    await c.advance(2500);
    assert.ok(link.status.noReplyMs >= 2000, 'a late pong shows before the deadline');
    await c.advance(2500);
    assert.equal(sockets[0].destroyed, true);
    assert.equal(link.status.state, 'unreachable');
    assert.equal(link.status.detail, 'no pong in 5 s');
    await c.advance(500);
    accept(sockets[1]);
    // The relay closes the old socket when the new one takes the room.
    sockets[0].emit('close', { code: 4409 });
    assert.deepEqual(outcomes.final, []);
    assert.equal(link.status.state, 'accepted');
  });

  test('4409 on the live socket is final: share taken over; 4410 is final: revoked', async () => {
    for (const [result, final] of [[{ code: 4409 }, 'taken-over'], [{ code: 4410 }, 'revoked'], [{ status: 410 }, 'revoked'], [{ status: 403 }, 'refused']]) {
      const { c, sockets, link, code, derived, outcomes } = await setup();
      link.use(code, derived);
      sockets[0].emit('close', result);
      await c.advance(60_000);
      assert.deepEqual(outcomes.final.map((v) => v.final), [final]);
      assert.equal(sockets.length, 1, 'never retried');
    }
  });

  test('a new code lets the old socket go first: whatever the relay then sends it counts for nothing', async () => {
    for (const order of ['4409 first', '4410 first']) {
      const { c, sockets, link, code, derived, outcomes } = await setup();
      link.use(code, derived);
      accept(sockets[0]);
      const fresh = makeCode('tally.thast.live');
      link.use(fresh, await derive(fresh));
      assert.equal(sockets[0].destroyed, true);
      accept(sockets[1]);
      // The revocation's own socket takes the old room: the relay closes the
      // old publisher with 4409, and revocation brings 4410 to every socket.
      if (order === '4409 first') {
        sockets[0].emit('close', { code: 4409 });
        sockets[0].emit('close', { code: 4410 });
      } else {
        sockets[0].emit('close', { code: 4410 });
        sockets[0].emit('close', { code: 4409 });
      }
      await c.advance(30_000);
      assert.deepEqual(outcomes.final, [], order);
      assert.equal(link.status.state, 'accepted', order);
    }
  });

  test('a stop sends the engine\'s link-down frame before close 1001', async () => {
    const { sockets, link, engine, code, derived } = await setup();
    link.use(code, derived);
    accept(sockets[0]);
    await link.stop();
    assert.deepEqual(engine.log.at(-1), ['stop']);
    assert.equal(sockets[0].closedWith, 1001);
  });
});

describe('revoking a replaced code', () => {
  /** Waits for an asynchronous step (a key derivation) without a timed wait. */
async function until(condition) {
  for (let i = 0; i < 1000 && !condition(); i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition());
}

async function revoker() {
    const c = clock();
    const sockets = [];
    const results = { revoked: [], pending: [] };
    const r = new Revoker({
      connect: (request) => {
        const socket = new FakeSocket(request);
        sockets.push(socket);
        return socket;
      },
      derive,
      timers: c.timers,
      on: { revoked: (code) => results.revoked.push(code), pending: (code, detail) => results.pending.push(detail) },
    });
    return { c, sockets, results, r };
  }

  test('connects as the old room\'s publisher with its real view hash and sends replace; 4410 is done', async () => {
    const { sockets, results, r } = await revoker();
    const old = makeCode('relay.example.org');
    const derived = await derive(old);
    r.add(old);
    await until(() => sockets.length === 1);
    const { request } = sockets[0];
    assert.equal(request.host, 'relay.example.org', 'a code is revoked at its own relay');
    assert.equal(request.headers['X-Tally-View'], toBase64Url(derived.viewHash));
    sockets[0].emit('open');
    assert.deepEqual(sockets[0].sent, ['{"t":"replace"}']);
    sockets[0].emit('close', { code: 4410 });
    assert.deepEqual(results.revoked, [old]);
  });

  test('410 counts as done; anything else is tried again later, until stopped', async () => {
    const { c, sockets, results, r } = await revoker();
    const done = makeCode('tally.thast.live');
    r.add(done);
    await until(() => sockets.length === 1);
    sockets[0].emit('close', { status: 410 });
    assert.equal(results.revoked.length, 1);
    const later = makeCode('tally.thast.live');
    r.add(later);
    await until(() => sockets.length === 2);
    sockets[1].emit('close', { error: 'ECONNREFUSED' });
    assert.deepEqual(results.pending, ['ECONNREFUSED']);
    await c.advance(5000);
    await until(() => sockets.length === 3);
    sockets[2].emit('close', { code: 4409 });
    r.stop();
    await c.advance(120_000);
    assert.equal(sockets.length, 3);
  });
});
