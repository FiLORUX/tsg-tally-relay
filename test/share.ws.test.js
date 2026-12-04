// The sharer's WebSocket client: RFC 6455 frames (the examples of its §5.7),
// what a server may not send, and a raw server on the loopback interface for
// the handshake, refusals, masking, pings and closes.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { after, describe, test } from 'node:test';

import { connect, encodeFrame, FrameReader, MAX_MESSAGE_BYTES } from '../share/ws.js';

const hex = (text) => Buffer.from(text.replace(/\s+/g, ''), 'hex');
const accept = (key) => createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');

describe('frames', () => {
  test('a masked client text frame is RFC 6455 §5.7\'s', () => {
    assert.deepEqual(encodeFrame(0x1, Buffer.from('Hello'), hex('37fa213d')), hex('81 85 37 fa 21 3d 7f 9f 4d 51 58'));
  });

  test('the server frames of §5.7 read back, in any chunking', () => {
    const big = Buffer.alloc(256, 7);
    const huge = Buffer.alloc(65536, 9);
    const stream = Buffer.concat([
      hex('81 05 48 65 6c 6c 6f'),
      hex('01 03 48 65 6c'), hex('80 02 6c 6f'),
      hex('89 05 48 65 6c 6c 6f'),
      hex('82 7e 01 00'), big,
      hex('82 7f 00 00 00 00 00 01 00 00'), huge,
    ]);
    for (const chunk of [1, 3, 100, stream.length]) {
      const reader = new FrameReader();
      const out = [];
      for (let i = 0; i < stream.length; i += chunk) out.push(...reader.push(stream.subarray(i, i + chunk)));
      assert.deepEqual(out.map((m) => Object.keys(m)[0]), ['text', 'text', 'ping', 'binary', 'binary'], `chunks of ${chunk}`);
      assert.equal(out[0].text, 'Hello');
      assert.equal(out[1].text, 'Hello');
      assert.deepEqual(Buffer.from(out[3].binary), big);
      assert.equal(out[4].binary.length, MAX_MESSAGE_BYTES);
    }
  });

  test('what a server may not send ends the socket', () => {
    const cases = {
      'masked server frame': hex('81 85 37 fa 21 3d 7f 9f 4d 51 58'),
      'reserved bits': hex('c1 01 41'),
      'fragmented control frame': hex('09 00'),
      'long control frame': Buffer.concat([hex('89 7e 00 7e'), Buffer.alloc(126)]),
      'unknown opcode': hex('83 00'),
      'continuation without a message': hex('80 01 41'),
      'message too long': hex('82 7f 00 00 00 00 00 01 00 01'),
      'text not UTF-8': hex('81 02 c3 28'),
      'close code that may not be sent': hex('88 02 03 ed'),
      'close frame of one byte': hex('88 01 03'),
      'new message inside a fragmented one': Buffer.concat([hex('01 01 41'), hex('81 01 42')]),
    };
    for (const [name, bytes] of Object.entries(cases)) assert.throws(() => new FrameReader().push(bytes), { code: 'EPROTOCOL' }, name);
    assert.deepEqual(new FrameReader().push(hex('88 02 11 39')), [{ close: 4409, reason: '' }]);
  });
});

/** A server that speaks raw bytes, so the tests can send what a relay never would. */
async function server(onConnection) {
  const sockets = new Set();
  const listener = createServer((socket) => {
    sockets.add(socket);
    let buffer = Buffer.alloc(0);
    const head = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.off('data', head);
      const lines = buffer.subarray(0, end).toString('latin1').split('\r\n');
      const headers = Object.fromEntries(lines.slice(1).map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
      onConnection({ socket, request: lines[0], headers, rest: buffer.subarray(end + 4) });
    };
    socket.on('data', head);
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  return {
    port: listener.address().port,
    close: () => {
      for (const s of sockets) s.destroy();
      listener.close();
    },
  };
}

const upgraded = (headers, extra = '') =>
  `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(headers['sec-websocket-key'])}\r\n${extra}\r\n`;

/** Reads masked client frames, as a server must. */
function clientFrames(onFrame) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      assert.equal(buffer[1] & 0x80, 0x80, 'every client frame is masked');
      let length = buffer[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        length = buffer.readUInt16BE(2);
        at = 4;
      }
      if (buffer.length < at + 4 + length) return;
      const mask = buffer.subarray(at, at + 4);
      const payload = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      onFrame({ opcode: buffer[0] & 0x0f, payload, mask: Buffer.from(mask) });
      buffer = buffer.subarray(at + 4 + length);
    }
  };
}

const closed = (socket) => new Promise((resolve) => socket.on('close', resolve));

describe('the client against a raw server', () => {
  const servers = [];
  after(() => servers.forEach((s) => s.close()));
  const open = (srv, options = {}) => connect({ host: '127.0.0.1', port: srv.port, path: '/v1/rooms/x/publish', secure: false, ...options });

  test('sends its headers, checks the accept value, and takes frames that came with the 101 response', async () => {
    let seen;
    const srv = await server(({ socket, request, headers }) => {
      seen = { request, headers };
      socket.write(Buffer.concat([Buffer.from(upgraded(headers)), hex('81 15'), Buffer.from('{"t":"viewers","n":0}')]));
    });
    servers.push(srv);
    const socket = open(srv, { headers: { Authorization: 'Bearer abc', 'X-Tally-View': 'def' } });
    const [text] = await once(socket, 'text');
    assert.equal(text, '{"t":"viewers","n":0}');
    assert.equal(seen.request, 'GET /v1/rooms/x/publish HTTP/1.1');
    assert.equal(seen.headers.authorization, 'Bearer abc');
    assert.equal(seen.headers['x-tally-view'], 'def');
    assert.equal(seen.headers['sec-websocket-version'], '13');
    assert.equal(Buffer.from(seen.headers['sec-websocket-key'], 'base64').length, 16);
    assert.equal(seen.headers['sec-websocket-extensions'], undefined, 'no extension is offered');
    socket.destroy();
  });

  test('a wrong accept value, an extension or a subprotocol it did not ask for ends the handshake', async () => {
    for (const extra of ['Sec-WebSocket-Extensions: permessage-deflate\r\n', 'Sec-WebSocket-Protocol: chat\r\n', null]) {
      const srv = await server(({ socket, headers }) => {
        socket.write(extra === null ? upgraded({ 'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==' }) : upgraded(headers, extra));
      });
      servers.push(srv);
      assert.deepEqual(await closed(open(srv)), { error: 'EHANDSHAKE' });
    }
  });

  test('a refused upgrade reports its HTTP status; a redirect is a refusal and is not followed', async () => {
    let followed = 0;
    const target = await server(() => (followed += 1));
    servers.push(target);
    for (const [status, extra] of [[403, ''], [410, ''], [429, ''], [301, `Location: http://127.0.0.1:${target.port}/\r\n`]]) {
      const srv = await server(({ socket }) => socket.end(`HTTP/1.1 ${status} No\r\nContent-Length: 0\r\n${extra}\r\n`));
      servers.push(srv);
      assert.deepEqual(await closed(open(srv)), { status });
    }
    assert.equal(followed, 0);
  });

  test('masks every frame with a fresh key, answers a ping with its payload, and echoes a close code', async () => {
    const frames = [];
    let serverSocket;
    let echoed;
    const echo = new Promise((resolve) => (echoed = resolve));
    const srv = await server(({ socket, headers }) => {
      serverSocket = socket;
      socket.on('data', clientFrames((f) => {
        frames.push(f);
        if (f.opcode === 0x8) echoed();
      }));
      socket.write(upgraded(headers));
    });
    servers.push(srv);
    const socket = open(srv);
    await once(socket, 'open');
    await socket.send(new Uint8Array([1, 2, 3]));
    await socket.send('{"t":"replace"}');
    serverSocket.write(hex('89 02 61 62'));
    serverSocket.write(hex('88 02 11 39'));
    assert.deepEqual(await closed(socket), { code: 4409 });
    await echo;
    assert.deepEqual(frames.map((f) => f.opcode), [0x2, 0x1, 0xa, 0x8]);
    assert.deepEqual([...frames[0].payload], [1, 2, 3]);
    assert.equal(frames[1].payload.toString(), '{"t":"replace"}');
    assert.equal(frames[2].payload.toString(), 'ab', 'the pong carries the ping\'s payload');
    assert.equal(frames[3].payload.readUInt16BE(0), 4409, 'the close code is echoed');
    assert.equal(new Set(frames.map((f) => f.mask.toString('hex'))).size, frames.length, 'a fresh mask for every frame');
  });

  test('a close the client starts ends when the server answers, and the server\'s code is reported', async () => {
    const srv = await server(({ socket, headers }) => {
      socket.on('data', clientFrames((f) => {
        if (f.opcode === 0x8) socket.end(Buffer.concat([hex('88 02'), f.payload.subarray(0, 2)]));
      }));
      socket.write(upgraded(headers));
    });
    servers.push(srv);
    const socket = open(srv);
    await once(socket, 'open');
    socket.close(1001);
    assert.deepEqual(await closed(socket), { code: 1001 });
  });

  test('after destroy nothing more is emitted, whatever the server sends', async () => {
    let serverSocket;
    const srv = await server(({ socket, headers }) => {
      serverSocket = socket;
      socket.write(upgraded(headers));
    });
    servers.push(srv);
    const socket = open(srv);
    await once(socket, 'open');
    const events = [];
    for (const name of ['text', 'binary', 'close', 'pong']) socket.on(name, () => events.push(name));
    socket.destroy();
    serverSocket.write(hex('88 02 11 39'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, []);
    await assert.rejects(socket.send('late'), /not open/);
  });

  test('a connection that ends without a close frame is 1006; a refused connection is its error code', async () => {
    const srv = await server(({ socket, headers }) => {
      socket.write(upgraded(headers));
      socket.destroy();
    });
    servers.push(srv);
    assert.deepEqual(await closed(open(srv)), { code: 1006 });
    const gone = await server(() => {});
    servers.push(gone);
    const port = gone.port;
    gone.close();
    assert.deepEqual(await closed(connect({ host: '127.0.0.1', port, path: '/', secure: false })), { error: 'ECONNREFUSED' });
  });
});
