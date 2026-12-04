// The TCP source after a stall or a halt. A UDP receive queue is drained by
// the poll that finds it readable; a TCP sender is not: what it holds back
// behind a closed receive window, in its own buffers or in a hop between,
// arrives after the sharer's loop has found the socket empty, and would be
// read as fresh. So every TCP connection is ended when the table is
// discarded, and a connection accepted is counted as a read. These tests run
// the real Engine and the real listeners on loopback.

import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, test } from 'node:test';
import { Worker } from 'node:worker_threads';

import { LAMP_RED } from '../protocol/constants.js';
import { SharerClock } from '../share/clock.js';
import { Engine, STALL_MS } from '../share/engine.js';
import { listen } from '../share/listen.js';
import { TslSource } from '../share/source.js';
import { Mapping } from '../share/tsl.js';

/** A TSL 5.0 packet, display `input` RED, with `label`; framed for TCP. */
function framed(input, label = '') {
  const text = Buffer.from(label, 'latin1');
  const bytes = Buffer.alloc(12 + text.length);
  bytes.writeUInt16LE(bytes.length - 2, 0);
  bytes.writeUInt16LE(input, 6);
  bytes.writeUInt16LE(0xd0, 8);
  bytes.writeUInt16LE(text.length, 10);
  text.copy(bytes, 12);
  const out = [0xfe, 0x02];
  for (const byte of bytes) out.push(...(byte === 0xfe ? [0xfe, 0xfe] : [byte]));
  return Buffer.from(out);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
let nextPort = 18_960;

/** An engine on a clock the test moves forward by hand, its listeners on loopback. */
async function rig() {
  let mono = 50_000;
  let wall = 1_800_000_000_000;
  const clock = new SharerClock({ monotonic: () => mono, wall: () => wall });
  const source = new TslSource({ mapping: new Mapping() });
  const events = [];
  const engine = new Engine({
    clock, source, random: (n) => new Uint8Array(n), onEvent: (event) => events.push(event),
    timers: { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0 },
  });
  const port = (nextPort += 1);
  const listeners = await listen({ port, bind: '127.0.0.1', engine });
  return {
    engine, source, events, listeners, port,
    advance(ms, { halt = false } = {}) {
      wall += ms;
      if (!halt) mono += ms;
    },
  };
}

function connectTo(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1' }, () => resolve(socket));
    socket.once('error', reject);
  });
}

/** Resolves true when `socket` closes within `ms`, false otherwise: a missing close never hangs the test. */
function closes(socket, ms = 1000) {
  if (socket.destroyed) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(true);
    });
    socket.on('error', () => {});
  });
}

describe('the TCP source when the table is discarded', () => {
  for (const [name, discard] of [['a stall', (r) => r.advance(STALL_MS + 50)], ['a halt', (r) => r.advance(500, { halt: true })]]) {
    test(`${name} closes every TCP connection; one opened after the drain is read`, async () => {
      const r = await rig();
      try {
        const client = await connectTo(r.port);
        client.write(framed(1));
        await settle();
        assert.equal(r.source.inputs().length, 1);
        discard(r);
        r.engine.tick();
        assert.equal(await closes(client), true, 'the connection was left open');
        assert.equal(r.source.inputs().length, 0, 'the table was discarded');
        await settle();
        assert.equal(r.engine.suspect, false, 'the drain was found');
        const again = await connectTo(r.port);
        again.write(framed(2));
        await settle();
        assert.deepEqual(r.source.inputs().map((e) => e.input), [2]);
        again.destroy();
      } finally {
        r.listeners.close();
      }
    });
  }

  test('a connection accepted while packets are dropped is closed at once, unread', async () => {
    const r = await rig();
    try {
      r.engine.tick();
      await settle();
      r.advance(STALL_MS + 50);
      // The stall is found by a read; nothing in this turn's check phase has run yet.
      r.engine.read();
      assert.equal(r.engine.suspect, true);
      const client = net.connect({ port: r.port, host: '127.0.0.1' });
      client.on('error', () => {});
      client.write(framed(1));
      // Keep the engine suspect until the connection is accepted.
      const hold = setInterval(() => r.engine.read(), 1);
      const closed = await closes(client);
      clearInterval(hold);
      client.destroy();
      assert.equal(closed, true, 'a connection accepted while suspect was kept');
      await settle();
      assert.equal(r.source.inputs().length, 0);
    } finally {
      r.listeners.close();
    }
  });

  test('with no stall and no halt, connections stay open', async () => {
    const r = await rig();
    try {
      const client = await connectTo(r.port);
      for (let i = 0; i < 5; i += 1) {
        r.advance(50);
        r.engine.tick();
        client.write(framed(1));
        await settle();
      }
      assert.equal(await closes(client, 100), false);
      assert.equal(r.listeners.connections, 1);
      assert.equal(r.events.filter((e) => e.type === 'stall' || e.type === 'halt').length, 0);
      client.destroy();
    } finally {
      r.listeners.close();
    }
  });
});

// A worker thread plays a TSL sender and a hop between it and the sharer:
// 4000-byte RED packets every 1 ms (4 MB/s, more than the loopback buffers
// hold over the stall), each labelled with the instant it was made, through
// a hop that passes 64 kB every 4 ms (16 MB/s) and honours backpressure, so a backlog builds behind a closed receive window and then
// arrives in bursts with gaps between. It stops making packets 100 ms before
// the sharer's loop resumes. When its connection is ended it drops what it
// held, as a sender's TCP stack does, and connects again.
const SENDER = `
const { workerData, parentPort } = require('node:worker_threads');
const net = require('node:net');
const { port, shared } = workerData;
const flag = new Int32Array(shared);
const now = () => performance.timeOrigin + performance.now();
function framed(label) {
  const text = Buffer.from(label.padEnd(3986, '.'), 'latin1');
  const bytes = Buffer.alloc(12 + text.length);
  bytes.writeUInt16LE(bytes.length - 2, 0);
  bytes.writeUInt16LE(1, 6);
  bytes.writeUInt16LE(0xd0, 8);
  bytes.writeUInt16LE(text.length, 10);
  text.copy(bytes, 12);
  return Buffer.concat([Buffer.from([0xfe, 0x02]), bytes]);
}
let socket = null;
let queue = [];
let closed = 0;
function open() {
  queue = [];
  socket = net.connect({ port, host: '127.0.0.1' });
  socket.on('error', () => {});
  socket.on('close', () => { closed += 1; socket = null; if (Atomics.load(flag, 1) === 0) setTimeout(open, 5); });
}
open();
const make = setInterval(() => {
  if (Atomics.load(flag, 0) === 1) return;
  if (socket) queue.push(framed(String(now())));
}, 1);
const hop = setInterval(() => {
  if (!socket || socket.writableLength > 0) return;
  let budget = 64_000;
  while (queue.length && budget > 0) { const p = queue.shift(); budget -= p.length; socket.write(p); }
}, 4);
parentPort.on('message', () => {
  Atomics.store(flag, 1, 1);
  clearInterval(make); clearInterval(hop);
  if (socket) socket.destroy();
  parentPort.postMessage({ closed });
});
`;

describe('the TCP source through a real stall', () => {
  test('nothing a TCP sender held back during a stall is taken as fresh', async (t) => {
    const clock = new SharerClock();
    const source = new TslSource({ mapping: new Mapping(), names: true });
    const events = [];
    const engine = new Engine({ clock, source, random: (n) => new Uint8Array(n), onEvent: (event) => events.push(event) });
    // Every packet taken: how long before its reading it was made, on the wall clock both threads share.
    const ages = [];
    const taken = {
      read: () => engine.read(),
      refuse: (...a) => engine.refuse(...a),
      set onDiscard(handler) {
        engine.onDiscard = handler;
      },
      packet(bytes, address, at) {
        const label = Buffer.from(bytes.subarray(12)).toString('latin1').replace(/\.+$/, '');
        ages.push(performance.timeOrigin + performance.now() - Number(label));
        return engine.packet(bytes, address, at);
      },
    };
    const port = (nextPort += 1);
    const listeners = await listen({ port, bind: '127.0.0.1', engine: taken });
    engine.startTicks();
    const shared = new SharedArrayBuffer(8);
    const flag = new Int32Array(shared);
    const worker = new Worker(SENDER, { eval: true, workerData: { port, shared } });
    try {
      await new Promise((resolve) => setTimeout(resolve, 600));
      const before = ages.length;
      assert.ok(before > 100, `only ${before} packets before the stall`);
      // The loop stops for 1.5 s; the sender stops 100 ms before it resumes.
      const blocker = new Int32Array(new SharedArrayBuffer(4));
      const until = performance.now() + 1500;
      const stopAt = until - 100;
      while (performance.now() < until) {
        if (performance.now() >= stopAt) Atomics.store(flag, 0, 1);
        Atomics.wait(blocker, 0, 0, Math.max(1, Math.min(10, until - performance.now())));
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const after = ages.slice(before);
      const worst = Math.max(0, ...after);
      t.diagnostic(`${before} packets before the stall; ${after.length} taken after it, oldest ${Math.round(worst)} ms; events ${events.map((e) => e.type).join(', ')}`);
      assert.ok(events.some((e) => e.type === 'stall'), 'the stall was not found');
      assert.ok(worst < 250, `a packet made ${Math.round(worst)} ms before it was read was taken after the stall`);
      assert.equal(source.inputs().length, 0, 'the table holds a confirmation from the stall');
    } finally {
      engine.stopTicks();
      worker.postMessage('stop');
      await new Promise((resolve) => worker.once('message', resolve));
      await worker.terminate();
      listeners.close();
    }
  });
});
