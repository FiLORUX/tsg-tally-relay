// One room, one Durable Object: at most one publisher and a bounded number
// of viewers, and bytes passed between them. The relay cannot read a frame:
// it holds no key. It stores nothing but the single fact that a code has
// been replaced, and drops that after thirty days.
//
// It uses the WebSocket Hibernation API and sets no timer, so an object with
// nothing to do can be removed from memory while its sockets stay open. What
// a socket needs to survive that is in its attachment.

import { DurableObject } from 'cloudflare:workers';

import { fromBase64Url, toBase64Url } from '../protocol/bytes.js';
import {
  CHALLENGE_BYTES, CLOSE_BAD_MESSAGE, CLOSE_CODE_REPLACED, CLOSE_PUBLISHER_REPLACED, CLOSE_TOO_MANY_MESSAGES,
  CLOSE_WRONG_CODE, HEADER_BYTES, MAX_FRAME_BYTES, SECRET_BYTES, TAG_BYTES, TYPE_CHALLENGE, TYPE_NAMES, TYPE_STATE,
  VERSION,
} from '../protocol/constants.js';
import { sha256 } from '../protocol/crypto.js';
import { PUBLISHER_BUCKET, TokenBucket, VIEWER_BUCKET } from './limits.js';

const PUBLISHER = 'publisher';
const VIEWER = 'viewer';
const OPEN = 1;
const TOMBSTONE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_VIEWERS = 40;

export class TallyRoom extends DurableObject {
  #buckets = new WeakMap();
  #replaced = false;

  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.#replaced = (await ctx.storage.get('replaced')) === true;
    });
  }

  /** The Worker has already checked the path, the method and the room id. */
  async fetch(request) {
    const role = new URL(request.url).pathname.endsWith('/publish') ? PUBLISHER : VIEWER;
    const token = bearer(request);
    if (!token) return refuse(401, 'A token is required.');
    if (this.#replaced) return refuse(410, 'This code has been replaced.');

    let view;
    if (role === PUBLISHER) {
      // Already proved to own the room; it names what its viewers will show.
      view = request.headers.get('X-Tally-View');
      if (!fromBase64Url(view, 32)) return refuse(400, 'X-Tally-View is missing or malformed.');
    } else {
      view = toBase64Url(await sha256(token));
      const publisher = this.#publisher();
      if (publisher && publisher.deserializeAttachment().view !== view) return refuse(403, 'Wrong code.');
      const limit = Number(this.env.MAX_VIEWERS) || DEFAULT_MAX_VIEWERS;
      if (this.#viewers().length >= limit) return refuse(429, 'This room is full.');
    }

    const [client, server] = Object.values(new WebSocketPair());
    const previous = role === PUBLISHER ? this.#publisher() : null;
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role, view });

    if (role === PUBLISHER) {
      // The newest wins: a phone that changed network reconnects before the
      // relay has noticed that its old socket is dead.
      for (const old of this.ctx.getWebSockets(PUBLISHER)) {
        if (old !== server) close(old, CLOSE_PUBLISHER_REPLACED, 'Another publisher took over.');
      }
      let count = 0;
      for (const viewer of this.#viewers()) {
        if (viewer.deserializeAttachment().view !== view) {
          close(viewer, CLOSE_WRONG_CODE, 'Wrong code.');
        } else {
          count += 1;
          if (!previous) send(viewer, presence(true));
        }
      }
      send(server, viewerCount(count));
    } else {
      send(server, presence(this.#publisher() !== null));
      this.#tellPublisher();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    const attachment = socket.deserializeAttachment();
    if (!attachment || socket.readyState !== OPEN) return;
    const nowMs = Date.now();
    let bucket = this.#buckets.get(socket);
    const shape = attachment.role === PUBLISHER ? PUBLISHER_BUCKET : VIEWER_BUCKET;
    if (!bucket) {
      bucket = new TokenBucket(shape, nowMs);
      this.#buckets.set(socket, bucket);
    }
    if (!bucket.take(nowMs)) {
      if (bucket.dropped > shape.maxDropped) close(socket, CLOSE_TOO_MANY_MESSAGES, 'Too many messages.');
      return;
    }

    if (typeof message === 'string') {
      if (attachment.role === PUBLISHER && message === '{"t":"replace"}') return this.#replace();
      return close(socket, CLOSE_BAD_MESSAGE, 'Unknown message.');
    }
    const bytes = new Uint8Array(message);
    if (attachment.role === PUBLISHER) {
      const sized = bytes.length >= HEADER_BYTES + TAG_BYTES && bytes.length <= MAX_FRAME_BYTES;
      if (!sized || bytes[0] !== VERSION || (bytes[1] !== TYPE_STATE && bytes[1] !== TYPE_NAMES)) {
        return close(socket, CLOSE_BAD_MESSAGE, 'Not a frame.');
      }
      for (const viewer of this.#viewers()) {
        if (viewer.deserializeAttachment().view === attachment.view) send(viewer, message);
      }
    } else {
      if (bytes.length !== CHALLENGE_BYTES || bytes[0] !== VERSION || bytes[1] !== TYPE_CHALLENGE) {
        return close(socket, CLOSE_BAD_MESSAGE, 'Not a challenge.');
      }
      const publisher = this.#publisher();
      if (publisher && publisher.deserializeAttachment().view === attachment.view) send(publisher, message);
    }
  }

  webSocketClose(socket) {
    this.#departed(socket);
    close(socket, 1000, 'Closed.');
  }

  webSocketError(socket) {
    this.#departed(socket);
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
    this.#replaced = false;
  }

  async #replace() {
    this.#replaced = true;
    await this.ctx.storage.put('replaced', true);
    await this.ctx.storage.setAlarm(Date.now() + TOMBSTONE_MS);
    for (const socket of this.ctx.getWebSockets()) close(socket, CLOSE_CODE_REPLACED, 'This code has been replaced.');
  }

  #departed(socket) {
    const attachment = socket.deserializeAttachment();
    if (attachment?.role === PUBLISHER) {
      if (!this.#publisher(socket)) for (const viewer of this.#viewers()) send(viewer, presence(false));
    } else {
      this.#tellPublisher(socket);
    }
  }

  #publisher(except) {
    return this.ctx.getWebSockets(PUBLISHER).findLast((s) => s !== except && s.readyState === OPEN) ?? null;
  }

  #viewers(except) {
    return this.ctx.getWebSockets(VIEWER).filter((s) => s !== except && s.readyState === OPEN);
  }

  #tellPublisher(departing) {
    const publisher = this.#publisher();
    if (!publisher) return;
    const view = publisher.deserializeAttachment().view;
    send(publisher, viewerCount(this.#viewers(departing).filter((s) => s.deserializeAttachment().view === view).length));
  }
}

export function bearer(request) {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.get('Authorization') ?? '');
  return match ? fromBase64Url(match[1], SECRET_BYTES) : null;
}

export function refuse(status, message) {
  return new Response(`${message}\n`, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function presence(on) {
  return JSON.stringify({ t: 'publisher', on });
}

function viewerCount(n) {
  return JSON.stringify({ t: 'viewers', n });
}

/** A socket that is already going is not an error worth failing a room for. */
function send(socket, message) {
  try {
    socket.send(message);
  } catch (error) {
    console.warn('send failed', error.message);
  }
}

function close(socket, code, reason) {
  try {
    socket.close(code, reason);
  } catch (error) {
    console.warn('close failed', error.message);
  }
}
