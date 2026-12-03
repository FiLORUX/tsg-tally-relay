// The Worker and its Durable Object in a local Workers runtime, over real
// WebSockets. It needs a Wrangler that is already installed:
//
//   TALLY_WRANGLER=/path/to/node_modules/wrangler/bin/wrangler.js npm test
//
// Without the variable these tests are skipped, and say so. Nothing here
// touches a Cloudflare account: `wrangler dev` runs everything locally.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { toBase64Url } from '../protocol/bytes.js';
import {
  CLOSE_BAD_MESSAGE, CLOSE_CODE_REPLACED, CLOSE_PUBLISHER_REPLACED, CLOSE_TOO_MANY_MESSAGES, CLOSE_WRONG_CODE,
} from '../protocol/constants.js';
import { roomIdFor, sha256, viewTokenFor } from '../protocol/crypto.js';
import { Publisher, Viewer } from '../protocol/guard.js';

const wrangler = process.env.TALLY_WRANGLER;
const random = (n) => crypto.getRandomValues(new Uint8Array(n));

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
}

describe('the relay in a local Workers runtime', { skip: wrangler ? false : 'set TALLY_WRANGLER to run' }, () => {
  let child;
  let state;
  let host;
  let output = '';
  const sockets = [];

  before(async () => {
    const port = await freePort();
    host = `127.0.0.1:${port}`;
    state = await mkdtemp(join(tmpdir(), 'tally-relay-'));
    const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' };
    // A local run needs no account; none is offered to it.
    for (const name of Object.keys(env)) if (name.startsWith('CLOUDFLARE_') || name.startsWith('CF_')) delete env[name];
    child = spawn(
      process.execPath,
      [wrangler, 'dev', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(await freePort()),
        '--persist-to', state, '--var', 'MAX_VIEWERS:3', '--var', 'APP_IDS:ABCDE12345.se.thast.tally'],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    for (let i = 0; i < 300; i += 1) {
      try {
        if ((await fetch(`http://${host}/health`)).ok) return;
      } catch {
        // Not listening yet.
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`wrangler dev did not start:\n${output}`);
  });

  after(async () => {
    for (const s of sockets) s.close();
    if (child) {
      const gone = once(child, 'exit');
      // The group, so the runtime Wrangler started goes with it.
      process.kill(-child.pid, 'SIGTERM');
      await gone;
    }
    if (state) await rm(state, { recursive: true, force: true });
  });

  async function room() {
    const publisherToken = random(32);
    const roomSecret = random(32);
    const roomId = await roomIdFor(publisherToken);
    const viewToken = await viewTokenFor(roomSecret, roomId);
    return { publisherToken, roomSecret, roomId, viewToken, path: `/v1/rooms/${toBase64Url(roomId)}` };
  }

  const publisherHeaders = async (r, token = r.publisherToken) => ({
    Authorization: `Bearer ${toBase64Url(token)}`, 'X-Tally-View': toBase64Url(await sha256(r.viewToken)),
  });
  const viewerHeaders = (r, token = r.viewToken) => ({ Authorization: `Bearer ${toBase64Url(token)}` });

  /** An open socket with a queue of what it has received. */
  async function connect(path, headers) {
    const socket = new WebSocket(`ws://${host}${path}`, { headers });
    socket.binaryType = 'arraybuffer';
    sockets.push(socket);
    const queue = [];
    const waiting = [];
    socket.addEventListener('message', (event) => {
      const value = typeof event.data === 'string' ? JSON.parse(event.data) : new Uint8Array(event.data);
      if (waiting.length) waiting.shift()(value);
      else queue.push(value);
    });
    const closed = new Promise((resolve) => socket.addEventListener('close', (e) => resolve(e.code)));
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve);
      socket.addEventListener('error', () => reject(new Error(`could not open ${path}`)));
    });
    const next = () =>
      new Promise((resolve, reject) => {
        if (queue.length) return resolve(queue.shift());
        const timer = setTimeout(() => reject(new Error('nothing arrived')), 5000);
        waiting.push((value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    return { socket, next, closed, queue, send: (m) => socket.send(m) };
  }

  /** The HTTP status that refused an upgrade. */
  function refused(path, headers) {
    return new Promise((resolve, reject) => {
      const attempt = request(`http://${host}${path}`, {
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'AAAAAAAAAAAAAAAAAAAAAA==', ...headers },
      });
      attempt.on('response', (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      attempt.on('upgrade', (response, socket) => {
        socket.destroy();
        resolve(101);
      });
      attempt.on('error', reject);
      attempt.end();
    });
  }

  test('serves the association file, the landing page and health', async () => {
    const file = await fetch(`http://${host}/.well-known/apple-app-site-association`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'application/json');
    assert.match(await (await fetch(`http://${host}/j`)).text(), /Open in Thåst Tally/);
    assert.equal((await fetch(`http://${host}/nothing`)).status, 404);
  });

  test('refuses what has no right to a room', async () => {
    const r = await room();
    assert.equal(await refused(`${r.path}/watch`, {}), 401);
    assert.equal(await refused(`/v1/rooms/short/watch`, viewerHeaders(r)), 404);
    // A viewer's token, and a stranger's, cannot publish.
    assert.equal(await refused(`${r.path}/publish`, await publisherHeaders(r, r.viewToken)), 403);
    assert.equal(await refused(`${r.path}/publish`, await publisherHeaders(r, random(32))), 403);
    assert.equal(await refused(`${r.path}/publish`, { Authorization: `Bearer ${toBase64Url(r.publisherToken)}` }), 400);
    await connect(`${r.path}/publish`, await publisherHeaders(r));
    assert.equal(await refused(`${r.path}/watch`, viewerHeaders(r, random(32))), 403);
  });

  test('carries a challenge up and a sealed state down, end to end', async () => {
    const r = await room();
    const clock = () => Math.floor(performance.now());
    const viewer = new Viewer({ roomSecret: r.roomSecret, roomId: r.roomId, startedMs: clock() - 100 });
    const v = await connect(`${r.path}/watch`, viewerHeaders(r));
    assert.deepEqual(await v.next(), { t: 'publisher', on: false });
    const p = await connect(`${r.path}/publish`, await publisherHeaders(r));
    assert.deepEqual(await p.next(), { t: 'viewers', n: 1 });
    assert.deepEqual(await v.next(), { t: 'publisher', on: true });

    const publisher = await Publisher.create({ roomSecret: r.roomSecret, roomId: r.roomId, epoch: random(16), startedMs: clock() });
    v.send(viewer.challenge(clock(), random(16)));
    assert.ok(publisher.receive(await p.next()));
    const now = clock();
    p.send(await publisher.state({ link: true, confirmedAtMs: now, entries: [{ input: 3, lamps: 1, confirmedAtMs: now }] }, clock));
    assert.deepEqual(await viewer.receive(await v.next(), clock), { accepted: true, reason: 'state' });
    assert.deepEqual(viewer.state(3, clock()), { kind: 'lit', lamps: 1 });

    p.socket.close(1000);
    assert.deepEqual(await v.next(), { t: 'publisher', on: false });
  });

  test('holds a waiting viewer with the wrong code out once the publisher arrives', async () => {
    const r = await room();
    const stranger = await connect(`${r.path}/watch`, viewerHeaders(r, random(32)));
    const p = await connect(`${r.path}/publish`, await publisherHeaders(r));
    assert.equal(await stranger.closed, CLOSE_WRONG_CODE);
    assert.deepEqual(await p.next(), { t: 'viewers', n: 0 });
  });

  test('admits no more viewers than its limit', async () => {
    const r = await room();
    for (let i = 0; i < 3; i += 1) await connect(`${r.path}/watch`, viewerHeaders(r));
    assert.equal(await refused(`${r.path}/watch`, viewerHeaders(r)), 429);
  });

  test('never passes a viewer\'s frame to another viewer', async () => {
    const r = await room();
    const p = await connect(`${r.path}/publish`, await publisherHeaders(r));
    const a = await connect(`${r.path}/watch`, viewerHeaders(r));
    const b = await connect(`${r.path}/watch`, viewerHeaders(r));
    await b.next();
    const forged = new Uint8Array(80);
    forged.set([1, 1]);
    a.send(forged);
    assert.equal(await a.closed, CLOSE_BAD_MESSAGE);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(b.queue.length, 0);
    assert.equal(p.socket.readyState, WebSocket.OPEN);
  });

  test('closes a viewer that will not stop challenging', async () => {
    const r = await room();
    await connect(`${r.path}/publish`, await publisherHeaders(r));
    const v = await connect(`${r.path}/watch`, viewerHeaders(r));
    const challenge = new Uint8Array(19);
    challenge.set([1, 0x10]);
    for (let i = 0; i < 60; i += 1) v.send(challenge);
    assert.equal(await v.closed, CLOSE_TOO_MANY_MESSAGES);
  });

  test('lets the newest publisher take over without telling viewers it left', async () => {
    const r = await room();
    const first = await connect(`${r.path}/publish`, await publisherHeaders(r));
    const v = await connect(`${r.path}/watch`, viewerHeaders(r));
    assert.deepEqual(await v.next(), { t: 'publisher', on: true });
    await connect(`${r.path}/publish`, await publisherHeaders(r));
    assert.equal(await first.closed, CLOSE_PUBLISHER_REPLACED);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(v.queue, []);
  });

  test('ends a replaced code for good', async () => {
    const r = await room();
    const p = await connect(`${r.path}/publish`, await publisherHeaders(r));
    const v = await connect(`${r.path}/watch`, viewerHeaders(r));
    p.send('{"t":"replace"}');
    assert.equal(await v.closed, CLOSE_CODE_REPLACED);
    assert.equal(await p.closed, CLOSE_CODE_REPLACED);
    assert.equal(await refused(`${r.path}/watch`, viewerHeaders(r)), 410);
    assert.equal(await refused(`${r.path}/publish`, await publisherHeaders(r)), 410);
  });
});
