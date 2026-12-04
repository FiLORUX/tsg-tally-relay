// The headless sharer against the relay's own Worker in a local Workers
// runtime, with a simulated TSL sender and the reference Viewer: a datagram
// to a lamp, stale at three seconds, no frames while nobody watches, a lost
// socket, a restart, a new code, a takeover and a clean stop. It needs an
// installed Wrangler, as relay.integration.test.js does:
//
//   TALLY_WRANGLER=/path/to/node_modules/wrangler/bin/wrangler.js npm test
//
// Without the variable it is skipped, and says so. Times here are real: it
// is a check of the whole, not part of the gate's simulations.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { toBase64Url } from '../protocol/bytes.js';
import { LAMP_RED } from '../protocol/constants.js';
import { Viewer } from '../protocol/guard.js';
import { derive, readKeep } from '../share/code.js';
import { main } from '../share/main.js';
import { connect } from '../share/ws.js';

/** These tests are not about the host's time daemon: the slew check (share/timesync.js) has its own. */
const noSlewCheck = async () => null;

const wrangler = process.env.TALLY_WRANGLER;
const clock = () => performance.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
}

/** A TSL UMD 5.0 packet: display `input`, the left lamp red when `lamps` has RED. */
function tsl(input, lamps) {
  const bytes = Buffer.alloc(12);
  bytes.writeUInt16LE(10, 0);
  bytes.writeUInt16LE(input, 6);
  bytes.writeUInt16LE(0xc0 | (lamps & LAMP_RED ? 0x10 : 0), 8);
  return bytes;
}

async function until(condition, ms, what) {
  const end = clock() + ms;
  while (clock() < end) {
    if (await condition()) return;
    await sleep(20);
  }
  throw new Error(`${what}: not within ${ms} ms`);
}

describe('the headless sharer through the relay in a local Workers runtime', { skip: wrangler ? false : 'set TALLY_WRANGLER to run' }, () => {
  let child;
  let state;
  let relayPort;
  let output = '';
  const cleanup = [];

  before(async () => {
    relayPort = await freePort();
    state = await mkdtemp(join(tmpdir(), 'tally-share-relay-'));
    const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' };
    // A local run needs no account; none is offered to it.
    for (const name of Object.keys(env)) if (name.startsWith('CLOUDFLARE_') || name.startsWith('CF_')) delete env[name];
    child = spawn(
      process.execPath,
      [wrangler, 'dev', '--ip', '127.0.0.1', '--port', String(relayPort), '--inspector-port', String(await freePort()), '--persist-to', state],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    for (let i = 0; i < 300; i += 1) {
      try {
        if ((await fetch(`http://127.0.0.1:${relayPort}/health`)).ok) return;
      } catch {
        // Not listening yet.
      }
      await sleep(200);
    }
    throw new Error(`wrangler dev did not start:\n${output}`);
  });

  after(async () => {
    for (const undo of cleanup.reverse()) await undo();
    if (child) {
      const gone = once(child, 'exit');
      process.kill(-child.pid, 'SIGTERM');
      await gone;
    }
    if (state) await rm(state, { recursive: true, force: true });
  });

  /** A sharer in log form on its own TSL port; `lines` is what it printed. */
  function sharer(keep, port, { silenceMs = 2000 } = {}) {
    const out = new PassThrough();
    const err = new PassThrough();
    const s = { lines: [], control: {}, port, keep };
    out.on('data', (d) => s.lines.push(...String(d).trim().split('\n')));
    err.on('data', (d) => s.lines.push(...String(d).trim().split('\n')));
    s.done = main({
      timeSync: noSlewCheck,
      argv: ['--keep', keep, '--log', '--bind', '127.0.0.1', '--port', String(port), '--relay', 'relay.test'],
      env: {}, stdout: out, stderr: err, stdin: null, signals: false, control: s.control,
      endpoint: { host: '127.0.0.1', port: relayPort }, tuning: { silenceMs },
    });
    return s;
  }

  /** A TSL sender repeating `lamps` on `input` every 200 ms while on. */
  function sender(port) {
    const udp = createSocket('udp4');
    const s = { lamps: LAMP_RED, on: true, last: null };
    const timer = setInterval(() => {
      if (!s.on) return;
      udp.send(tsl(3, s.lamps), port, '127.0.0.1');
      s.last = clock();
    }, 200);
    cleanup.push(() => {
      clearInterval(timer);
      udp.close();
    });
    return s;
  }

  /** The reference Viewer on its own socket, challenging on its own schedule. */
  async function viewer(code) {
    const derived = await derive(code);
    const v = { model: new Viewer({ roomSecret: code.roomSecret, roomId: derived.roomId, startedMs: clock() }), verdicts: [], texts: [], closed: null };
    v.socket = connect({
      host: '127.0.0.1', port: relayPort, secure: false,
      path: `/v1/rooms/${toBase64Url(derived.roomId)}/watch`,
      headers: { Authorization: `Bearer ${toBase64Url(derived.viewToken)}` },
    });
    v.socket.on('binary', async (bytes) => v.verdicts.push((await v.model.receive(bytes, clock)).reason));
    v.socket.on('text', (text) => {
      v.texts.push(text);
      const word = JSON.parse(text);
      if (word.t === 'publisher') v.model.publisherPresence(word.on);
    });
    v.socket.on('close', (result) => (v.closed = result));
    const timer = setInterval(() => {
      if (v.socket.isOpen && v.model.challengeDue(clock())) v.socket.send(v.model.challenge(clock(), new Uint8Array(randomBytes(16)))).catch(() => {});
    }, 50);
    v.stop = () => {
      clearInterval(timer);
      v.socket.destroy();
    };
    cleanup.push(v.stop);
    await once(v.socket, 'open');
    v.state = () => v.model.state(3, clock());
    return v;
  }

  test('a datagram to a lamp, stale three seconds after the source stops, and no frames while nobody watches', async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'tally-share-it-'));
    cleanup.push(() => rm(folder, { recursive: true, force: true }));
    const port = await freePort();
    const s = sharer(join(folder, 'code.json'), port);
    const send = sender(port);
    await until(async () => (await readKeep(s.keep).catch(() => null)) && s.lines.some((l) => / waiting | sharing /.test(l)), 10_000, 'accepted');
    const { code } = await readKeep(s.keep);
    const v = await viewer(code);
    await until(() => v.state().kind === 'lit', 5000, 'RED at the viewer');
    assert.deepEqual(v.state(), { kind: 'lit', lamps: LAMP_RED });

    // The source goes quiet: RED must end no later than three seconds after the last datagram.
    send.on = false;
    const last = send.last;
    let lastLit = null;
    while (clock() < last + 4000) {
      if (v.state().kind === 'lit') lastLit = clock();
      await sleep(10);
    }
    assert.ok(lastLit !== null && lastLit < last + 3000, `RED until ${Math.round(lastLit - last)} ms after the last datagram`);
    t.diagnostic(`RED shown until ${Math.round(lastLit - last)} ms after the last datagram was sent`);
    assert.equal(v.state().reason, 'stale');

    // The viewer leaves: after the silence the sharer sends nothing, and says so.
    v.stop();
    send.on = true;
    await until(() => s.lines.some((l) => /frames=paused/.test(l)), 10_000, 'frames paused');
    // A viewer arriving is reported before its challenge, and is answered.
    const w = await viewer(code);
    await until(() => w.state().kind === 'lit', 5000, 'RED for a viewer joining a paused share');
    s.control.stop();
    assert.equal(await s.done, 0);
    await until(() => w.state().kind === 'noLink', 3000, 'NO LINK after the stop');
    assert.ok(['linkDown', 'publisherAbsent'].includes(w.state().reason), w.state().reason);
    assert.ok(w.verdicts.includes('state'));
  });

  test('a lost socket keeps the session; a restart is a new one, believed only after a challenge', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'tally-share-it-'));
    cleanup.push(() => rm(folder, { recursive: true, force: true }));
    const port = await freePort();
    const keep = join(folder, 'code.json');
    const s = sharer(keep, port);
    sender(port);
    await until(async () => Boolean(await readKeep(keep).catch(() => null)), 10_000, 'code');
    const { code } = await readKeep(keep);
    const v = await viewer(code);
    await until(() => v.state().kind === 'lit', 8000, 'RED');

    s.control.reconnect();
    const verdicts = v.verdicts.length;
    await sleep(1500);
    assert.ok(v.verdicts.slice(verdicts).includes('state'), 'frames on the new socket are taken without a new epoch');
    assert.ok(!v.verdicts.slice(verdicts).includes('unanchored'));
    assert.equal(v.state().kind, 'lit');

    s.control.stop();
    assert.equal(await s.done, 0);
    const again = sharer(keep, port);
    const before = v.verdicts.length;
    await until(() => v.verdicts.slice(before).includes('unanchored') || v.state().kind === 'lit', 10_000, 'the restarted session reaches the viewer');
    await until(() => v.state().kind === 'lit', 15_000, 'RED from the restarted sharer');
    again.control.stop();
    assert.equal(await again.done, 0);
  });

  test('a new code: the old room ends with 4410 and then 410; the new one shows RED', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'tally-share-it-'));
    cleanup.push(() => rm(folder, { recursive: true, force: true }));
    const port = await freePort();
    const keep = join(folder, 'code.json');
    const s = sharer(keep, port);
    sender(port);
    await until(async () => Boolean(await readKeep(keep).catch(() => null)), 10_000, 'code');
    const old = (await readKeep(keep)).code;
    const v = await viewer(old);
    await until(() => v.state().kind === 'lit', 8000, 'RED on the old code');

    s.control.key(0x4e);
    s.control.key(0x59);
    await until(() => v.closed !== null, 10_000, 'the old code ends at its viewer');
    assert.deepEqual(v.closed, { code: 4410 });
    await until(() => s.lines.some((l) => / old-code-revoked /.test(l)), 10_000, 'revocation logged');
    const kept = await readKeep(keep);
    assert.deepEqual(kept.retired, []);
    const late = await (async () => {
      const derived = await derive(old);
      const socket = connect({
        host: '127.0.0.1', port: relayPort, secure: false, path: `/v1/rooms/${toBase64Url(derived.roomId)}/watch`,
        headers: { Authorization: `Bearer ${toBase64Url(derived.viewToken)}` },
      });
      const [result] = await once(socket, 'close');
      return result;
    })();
    assert.deepEqual(late, { status: 410 });
    const w = await viewer(kept.code);
    await until(() => w.state().kind === 'lit', 8000, 'RED on the new code');
    s.control.stop();
    assert.equal(await s.done, 0);
  });

  test('a copy of the code elsewhere takes over: the first sharer ends with exit 5 and stays down', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'tally-share-it-'));
    cleanup.push(() => rm(folder, { recursive: true, force: true }));
    const keep = join(folder, 'code.json');
    const first = sharer(keep, await freePort());
    await until(() => first.lines.some((l) => / waiting /.test(l)), 10_000, 'first accepted');
    const copy = join(folder, 'copy.json');
    await copyFile(keep, copy);
    const second = sharer(copy, await freePort());
    assert.equal(await first.done, 5);
    assert.ok(first.lines.some((l) => / taken-over detail="close 4409" exit=5/.test(l)), first.lines.join('\n'));
    assert.equal((await readKeep(keep)).stopped.state, 'taken-over');
    // A supervisor restarting it finds the marker and never reaches the relay.
    const restarted = sharer(keep, await freePort());
    assert.equal(await restarted.done, 5);
    assert.ok(restarted.lines.some((l) => /--resume shares this code again/.test(l)));
    second.control.stop();
    assert.equal(await second.done, 0);
  });
});
