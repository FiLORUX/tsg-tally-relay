// A WebSocket client (RFC 6455) on node:https, for one socket: the sharer's
// to the relay. Node's own WebSocket reports a refused upgrade as close 1006
// without its HTTP status, so a revoked code (410) or a wrong one (403) would
// look like an outage and be retried for ever; and it cannot send a protocol
// ping, which is how a dead uplink is found without waking the relay's room.
//
// It speaks only what the relay needs: no extension, no subprotocol, no
// redirect, TLS always verified. Anything a server sends that this code cannot
// account for ends the socket.

import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** The relay sends 19-byte challenges and short text; nothing near this. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const CONNECT_TIMEOUT_MS = 10_000;
/** How long a close we started may wait for the relay's answer. */
const CLOSE_TIMEOUT_MS = 2000;

export const OPCODE = Object.freeze({ continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa });

/** Close codes a peer may put in a frame (RFC 6455 §7.4, and the IANA registry). */
export function isValidCloseCode(code) {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
}

/** One client frame: always final, always masked with `mask` (4 bytes). */
export function encodeFrame(opcode, payload, mask) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length]);
  } else if (length < 0x10000) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  const body = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i += 1) body[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, Buffer.from(mask), body]);
}

class ProtocolError extends Error {
  constructor(detail) {
    super(detail);
    this.code = 'EPROTOCOL';
  }
}

/**
 * Reads server frames from a byte stream. `push` returns the messages a chunk
 * completes: `{text}`, `{binary}`, `{ping}`, `{pong}` or `{close, reason}`.
 * It throws on anything RFC 6455 forbids a server to send.
 */
export class FrameReader {
  #buffer = Buffer.alloc(0);
  #fragments = null;
  #decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  push(chunk) {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : Buffer.from(chunk);
    const out = [];
    for (;;) {
      const frame = this.#next();
      if (!frame) return out;
      const message = this.#take(frame);
      if (message) out.push(message);
    }
  }

  #next() {
    const b = this.#buffer;
    if (b.length < 2) return null;
    const fin = Boolean(b[0] & 0x80);
    if (b[0] & 0x70) throw new ProtocolError('reserved bits set');
    const opcode = b[0] & 0x0f;
    if (b[1] & 0x80) throw new ProtocolError('masked server frame');
    let length = b[1] & 0x7f;
    let at = 2;
    if (length === 126) {
      if (b.length < 4) return null;
      length = b.readUInt16BE(2);
      at = 4;
    } else if (length === 127) {
      if (b.length < 10) return null;
      const long = b.readBigUInt64BE(2);
      if (long > BigInt(MAX_MESSAGE_BYTES)) throw new ProtocolError('frame too long');
      length = Number(long);
      at = 10;
    }
    if (length > MAX_MESSAGE_BYTES) throw new ProtocolError('frame too long');
    if (opcode >= 0x8) {
      if (!fin) throw new ProtocolError('fragmented control frame');
      if (length > 125) throw new ProtocolError('control frame too long');
    }
    if (b.length < at + length) return null;
    const payload = b.subarray(at, at + length);
    this.#buffer = b.subarray(at + length);
    return { fin, opcode, payload: Buffer.from(payload) };
  }

  #take({ fin, opcode, payload }) {
    switch (opcode) {
      case OPCODE.ping:
        return { ping: payload };
      case OPCODE.pong:
        return { pong: payload };
      case OPCODE.close: {
        if (payload.length === 0) return { close: 1005, reason: '' };
        if (payload.length === 1) throw new ProtocolError('close frame of one byte');
        const code = payload.readUInt16BE(0);
        if (!isValidCloseCode(code)) throw new ProtocolError('invalid close code');
        return { close: code, reason: this.#text(payload.subarray(2)) };
      }
      case OPCODE.text:
      case OPCODE.binary:
        if (this.#fragments) throw new ProtocolError('new message inside a fragmented one');
        this.#fragments = { opcode, parts: [payload], length: payload.length };
        break;
      case OPCODE.continuation:
        if (!this.#fragments) throw new ProtocolError('continuation without a message');
        this.#fragments.parts.push(payload);
        this.#fragments.length += payload.length;
        if (this.#fragments.length > MAX_MESSAGE_BYTES) throw new ProtocolError('message too long');
        break;
      default:
        throw new ProtocolError('unknown opcode');
    }
    if (!fin) return null;
    const { opcode: kind, parts } = this.#fragments;
    this.#fragments = null;
    const whole = Buffer.concat(parts);
    return kind === OPCODE.text ? { text: this.#text(whole) } : { binary: new Uint8Array(whole) };
  }

  #text(bytes) {
    try {
      return this.#decoder.decode(bytes);
    } catch {
      throw new ProtocolError('text is not UTF-8');
    }
  }
}

/**
 * A client socket. Events, each at most once except messages:
 * - `open`
 * - `text` (string), `binary` (Uint8Array), `pong`
 * - `close` with exactly one of: `{status}` for a refused upgrade (its HTTP
 *   status; a redirect is a refusal too), `{error}` for a failure of the
 *   network, TLS or protocol (a code such as ECONNREFUSED), or `{code}` for a
 *   close frame, 1006 when the connection ended without one.
 * After `destroy()` nothing more is emitted.
 */
export class RelaySocket extends EventEmitter {
  #request = null;
  #tcp = null;
  #reader = new FrameReader();
  #state = 'connecting';
  #closeSent = false;
  #closeTimer = null;
  #connectTimer = null;
  #pending = [];
  #now;

  constructor(now = () => performance.now()) {
    super();
    this.#now = now;
  }

  get isOpen() {
    return this.#state === 'open';
  }

  /** When the oldest write still waiting for the kernel was made, or null. */
  get oldestPendingMs() {
    return this.#pending.length ? this.#pending[0].at : null;
  }

  /** Bytes Node holds for this socket that the kernel has not yet taken. */
  get backlogBytes() {
    return this.#tcp?.writableLength ?? 0;
  }

  _start({ host, port, path, headers, secure, timeoutMs, random }) {
    const key = random(16).toString('base64');
    const options = {
      host,
      port,
      path,
      method: 'GET',
      agent: false,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key, ...headers },
    };
    if (secure) Object.assign(options, { servername: host, rejectUnauthorized: true, minVersion: 'TLSv1.2' });
    const request = (secure ? https : http).request(options);
    this.#request = request;
    this.#connectTimer = setTimeout(() => this.#fail('ETIMEDOUT'), timeoutMs);
    request.on('response', (response) => {
      response.resume();
      this.#finish({ status: response.statusCode });
    });
    request.on('upgrade', (response, tcp, head) => this.#upgraded(response, tcp, head, key));
    request.on('error', (error) => this.#fail(error.code ?? 'ERROR'));
    request.end();
  }

  #upgraded(response, tcp, head, key) {
    clearTimeout(this.#connectTimer);
    if (this.#state !== 'connecting') {
      tcp.destroy();
      return;
    }
    this.#tcp = tcp;
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    const h = response.headers;
    const handshake = response.statusCode === 101
      && String(h.upgrade ?? '').toLowerCase() === 'websocket'
      && String(h.connection ?? '').toLowerCase().split(/\s*,\s*/).includes('upgrade')
      && h['sec-websocket-accept'] === accept
      && h['sec-websocket-extensions'] === undefined
      && h['sec-websocket-protocol'] === undefined;
    if (!handshake) {
      this.#fail('EHANDSHAKE');
      return;
    }
    // The request is done with: destroying it now would take the socket too.
    this.#request = null;
    tcp.setNoDelay(true);
    tcp.on('data', (chunk) => this.#data(chunk));
    tcp.on('error', (error) => this.#ended({ code: 1006, error: error.code ?? 'ERROR' }));
    tcp.on('close', () => this.#ended({ code: 1006 }));
    this.#state = 'open';
    this.emit('open');
    // Frames that came in the same read as the 101 response.
    if (head?.length) this.#data(head);
  }

  #data(chunk) {
    if (this.#state === 'done') return;
    let messages;
    try {
      messages = this.#reader.push(chunk);
    } catch (error) {
      this.#fail(error.code ?? 'EPROTOCOL');
      return;
    }
    for (const message of messages) {
      if (this.#state === 'done') return;
      if (message.ping) this.#write(OPCODE.pong, message.ping).catch(() => {});
      else if (message.pong) this.emit('pong', message.pong);
      else if (message.close !== undefined) this.#closed(message.close);
      else if (message.text !== undefined) this.emit('text', message.text);
      else this.emit('binary', message.binary);
    }
  }

  #closed(code) {
    if (!this.#closeSent) {
      // Echo the code, as RFC 6455 §5.5.1 asks, then end the connection.
      const payload = Buffer.alloc(code === 1005 ? 0 : 2);
      if (code !== 1005) payload.writeUInt16BE(code, 0);
      this.#closeSent = true;
      this.#tcp.end(encodeFrame(OPCODE.close, payload, randomBytes(4)));
    } else {
      this.#tcp.end();
    }
    this.#finish({ code }, { graceful: true });
  }

  #ended(result) {
    this.#finish(result);
  }

  #fail(error) {
    this.#finish({ error });
  }

  #finish(result, { graceful = false } = {}) {
    if (this.#state === 'done') return;
    this.#state = 'done';
    clearTimeout(this.#connectTimer);
    clearTimeout(this.#closeTimer);
    this.#teardown(graceful);
    this.emit('close', result);
  }

  /** `graceful`: the connection is ending after a close frame, which must still be flushed. */
  #teardown(graceful = false) {
    for (const reject of this.#pending.splice(0).map((p) => p.reject)) reject(new Error('socket closed'));
    this.#request?.destroy();
    if (graceful && this.#tcp) {
      const tcp = this.#tcp;
      setTimeout(() => tcp.destroy(), CLOSE_TIMEOUT_MS).unref();
    } else {
      this.#tcp?.destroy();
    }
  }

  #write(opcode, payload) {
    return new Promise((resolve, reject) => {
      if (this.#state !== 'open') {
        reject(new Error('socket not open'));
        return;
      }
      const entry = { at: this.#now(), reject };
      this.#pending.push(entry);
      this.#tcp.write(encodeFrame(opcode, payload, randomBytes(4)), (error) => {
        const index = this.#pending.indexOf(entry);
        if (index >= 0) this.#pending.splice(index, 1);
        if (error) reject(error);
        else resolve();
      });
    });
  }

  /** Resolves once the frame has been handed to the kernel. */
  send(data) {
    return typeof data === 'string'
      ? this.#write(OPCODE.text, Buffer.from(data, 'utf8'))
      : this.#write(OPCODE.binary, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  ping(payload = Buffer.alloc(0)) {
    return this.#write(OPCODE.ping, payload);
  }

  /** Starts the closing handshake; `close` follows when the relay answers, or after two seconds. */
  close(code = 1000) {
    if (this.#state !== 'open' || this.#closeSent) return;
    this.#closeSent = true;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    this.#tcp.write(encodeFrame(OPCODE.close, payload, randomBytes(4)), () => {});
    this.#closeTimer = setTimeout(() => this.#finish({ code }), CLOSE_TIMEOUT_MS);
  }

  /** Ends the socket at once; nothing more is emitted. */
  destroy() {
    if (this.#state === 'done') return;
    this.#state = 'done';
    clearTimeout(this.#connectTimer);
    clearTimeout(this.#closeTimer);
    this.removeAllListeners();
    this.#teardown();
  }
}

/**
 * Opens a socket to `wss://host:port/path` with `headers`. `secure: false`
 * (plain ws) exists for the tests and is reachable from no flag or variable.
 */
export function connect({ host, port = 443, path, headers = {}, secure = true, timeoutMs = CONNECT_TIMEOUT_MS, random = randomBytes, now }) {
  const socket = new RelaySocket(now);
  socket._start({ host, port, path, headers, secure, timeoutMs, random });
  return socket;
}
