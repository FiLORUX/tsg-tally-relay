// The sharer's connection to the relay (specification §3): one publisher
// socket at a time for the current code, and short-lived sockets that revoke
// replaced codes. Every close code is read on the socket it arrived on: a
// socket this code has let go of (a pong deadline, a new code) is destroyed
// and can no longer end anything, so the relay's 4409 to an abandoned socket,
// or the 4410 a revocation is waiting for, never stops the share.

import { toBase64Url } from '../protocol/bytes.js';

export const PING_MS = 5000;
export const PONG_DEADLINE_MS = 5000;
/** A ping unanswered for this long is shown before the deadline ends the socket. */
export const PONG_LATE_MS = 2000;
export const BACKOFF_FIRST_MS = 500;
export const BACKOFF_MAX_MS = 10_000;
/** Backoff starts again from its first step only after a socket stayed up this long. */
export const STABLE_MS = 10_000;
/** Closes for a malformed message in a row, with no stable socket between, that end the sharer. */
export const MAX_BAD_MESSAGES = 3;
const REVOKE_FIRST_MS = 5000;
const REVOKE_MAX_MS = 60_000;
const REVOKE_TIMEOUT_MS = 15_000;

/** The relay's only text to a publisher: `{"t":"viewers","n":N}`. Anything else is ignored. */
export function viewersOf(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return value && value.t === 'viewers' && Number.isInteger(value.n) && value.n >= 0 ? value.n : null;
}

/**
 * What ended a socket: `{final}` (taken-over, revoked, refused) when trying
 * again cannot help, else `{refused}` for the relay's own limits, or an
 * unreachable relay. `detail` is a status, close code or error code, never
 * a URL or a header.
 */
export function classify(result) {
  const { status, code, error } = result;
  if (code === 4409) return { final: 'taken-over', detail: 'close 4409' };
  if (code === 4410) return { final: 'revoked', detail: 'close 4410' };
  if (status === 410) return { final: 'revoked', detail: 'HTTP 410' };
  if (code === 4403) return { final: 'refused', detail: 'close 4403' };
  if (status === 400 || status === 401 || status === 403) return { final: 'refused', detail: `HTTP ${status}` };
  if (code === 4400 || code === 4429) return { refused: true, detail: `close ${code}` };
  if (status === 429) return { refused: true, detail: 'HTTP 429' };
  if (status !== undefined) return { detail: `HTTP ${status}` };
  if (error !== undefined) return { detail: error };
  return { detail: `close ${code}` };
}

function publisherRequest(code, derived) {
  return {
    host: code.host,
    path: `/v1/rooms/${toBase64Url(derived.roomId)}/publish`,
    // Tokens travel in headers only, never in the path.
    headers: { Authorization: `Bearer ${toBase64Url(code.publisherToken)}`, 'X-Tally-View': toBase64Url(derived.viewHash) },
  };
}

export class RelayLink {
  #engine;
  #connect;
  #timers;
  #now;
  #on;
  #code = null;
  #derived = null;
  #current = null;
  #accepted = false;
  #acceptedAt = null;
  #retry = null;
  #backoff = BACKOFF_FIRST_MS;
  #badMessages = 0;
  #pingTimer = null;
  #pingAt = null;
  #pongAt = null;
  #stopping = false;
  #status = { state: 'connecting' };

  /**
   * `connect({host, path, headers})` opens a socket (ws.js). `on` takes
   * `accepted()`, each time the relay accepts a socket; `final(verdict)`;
   * `fault(text)`; `status()` on every change.
   */
  constructor({ engine, connect, timers = { setTimeout, clearTimeout }, now = () => performance.now(), on = {} }) {
    this.#engine = engine;
    this.#connect = connect;
    this.#timers = timers;
    this.#now = now;
    this.#on = { accepted: () => {}, final: () => {}, fault: () => {}, status: () => {}, ...on };
  }

  /** Shares `code` from now on: any socket of the code before is let go first. */
  use(code, derived) {
    this.#abandon();
    this.#code = code;
    this.#derived = derived;
    this.#backoff = BACKOFF_FIRST_MS;
    this.#badMessages = 0;
    this.#open();
  }

  get status() {
    const now = this.#now();
    const out = { ...this.#status };
    if (out.state === 'accepted') {
      if (this.#pingAt !== null && (this.#pongAt === null || this.#pongAt < this.#pingAt) && now - this.#pingAt >= PONG_LATE_MS) out.noReplyMs = now - this.#pingAt;
      const oldest = this.#current?.oldestPendingMs ?? null;
      if (oldest !== null && now - oldest >= 1000) out.backlogMs = now - oldest;
    }
    if (out.retryAt !== undefined) out.retryInMs = Math.max(0, out.retryAt - now);
    return out;
  }

  #set(status) {
    this.#status = status;
    this.#on.status(status);
  }

  #open() {
    if (this.#stopping) return;
    this.#retry = null;
    this.#accepted = false;
    this.#acceptedAt = null;
    this.#pingAt = null;
    this.#pongAt = null;
    this.#set({ state: 'connecting' });
    const socket = this.#connect(publisherRequest(this.#code, this.#derived));
    this.#current = socket;
    socket.on('text', (text) => {
      if (socket !== this.#current) return;
      const viewers = viewersOf(text);
      if (viewers === null) return;
      if (!this.#accepted) {
        // The relay's first word to a publisher: only now has it accepted this one.
        this.#accepted = true;
        this.#acceptedAt = this.#now();
        this.#engine.attach(socket, viewers);
        this.#set({ state: 'accepted' });
        this.#schedulePing(socket);
        this.#on.accepted();
      } else {
        this.#engine.setViewers(viewers);
      }
      this.#on.status(this.#status);
    });
    socket.on('binary', (bytes) => {
      if (socket === this.#current && this.#accepted) this.#engine.challenge(bytes);
    });
    socket.on('pong', () => {
      if (socket === this.#current) this.#pongAt = this.#now();
    });
    socket.on('close', (result) => {
      if (socket === this.#current) this.#ended(socket, result);
    });
  }

  /** A ping every PING_MS; each must be answered within PONG_DEADLINE_MS. */
  #schedulePing(socket, delay = PING_MS) {
    this.#pingTimer = this.#timers.setTimeout(() => {
      if (socket !== this.#current) return;
      this.#pingAt = this.#now();
      socket.ping().catch(() => {});
      this.#pingTimer = this.#timers.setTimeout(() => {
        if (socket !== this.#current) return;
        if (this.#pongAt !== null && this.#pongAt >= this.#pingAt) {
          this.#schedulePing(socket, PING_MS - PONG_DEADLINE_MS);
          return;
        }
        // No answer: the uplink is gone, whatever the socket says. Let it
        // go for good, so nothing it may yet receive can count.
        this.#current = null;
        socket.destroy();
        this.#ended(socket, { error: 'no pong in 5 s' });
      }, PONG_DEADLINE_MS);
    }, delay);
  }

  #ended(socket, result) {
    this.#current = null;
    this.#timers.clearTimeout(this.#pingTimer);
    this.#engine.detach(socket);
    if (this.#stopping) return;
    const verdict = classify(result);
    if (verdict.final) {
      this.#set({ state: 'final', final: verdict.final, detail: verdict.detail });
      this.#on.final(verdict);
      return;
    }
    const now = this.#now();
    if (this.#acceptedAt !== null && now - this.#acceptedAt >= STABLE_MS) {
      this.#backoff = BACKOFF_FIRST_MS;
      this.#badMessages = 0;
    }
    if (result.code === 4400) {
      this.#badMessages += 1;
      if (this.#badMessages >= MAX_BAD_MESSAGES) {
        this.#set({ state: 'final', final: 'fault', detail: 'close 4400' });
        this.#on.fault(`relay closed the share ${MAX_BAD_MESSAGES} times for a malformed message (4400)`);
        return;
      }
    }
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, BACKOFF_MAX_MS);
    this.#set({ state: verdict.refused ? 'refused' : 'unreachable', detail: verdict.detail, retryAt: now + delay });
    this.#retry = this.#timers.setTimeout(() => this.#open(), delay);
  }

  #abandon() {
    this.#timers.clearTimeout(this.#retry);
    this.#timers.clearTimeout(this.#pingTimer);
    this.#retry = null;
    const socket = this.#current;
    this.#current = null;
    if (socket) {
      this.#engine.detach(socket);
      socket.destroy();
    }
  }

  /**
   * Ends the share: the engine's link-down frame, then close 1001 and up to
   * two seconds for the relay's answer.
   */
  async stop() {
    // From here no close may schedule a reconnect.
    this.#stopping = true;
    this.#timers.clearTimeout(this.#retry);
    await this.#engine.stop();
    this.#timers.clearTimeout(this.#pingTimer);
    const socket = this.#current;
    this.#current = null;
    if (!socket) return;
    await new Promise((resolve) => {
      if (!socket.isOpen) {
        resolve();
        return;
      }
      socket.on('close', resolve);
      socket.close(1001);
    });
    socket.destroy();
  }
}

/**
 * Revokes replaced codes: connects as the old room's publisher, naming its
 * real view hash (a wrong one would close its viewers as "Code mismatch"
 * rather than "Code revoked"), sends {"t":"replace"}, and counts 4410 on
 * that socket, or 410 for a room already ended, as done. Anything else is
 * tried again later.
 */
export class Revoker {
  #connect;
  #timers;
  #derive;
  #on;
  #pending = new Map();
  #stopped = false;

  /** `derive(code)` as in code.js; `on.revoked(code)`, `on.pending(code, detail)`. */
  constructor({ connect, derive, timers = { setTimeout, clearTimeout }, on = {} }) {
    this.#connect = connect;
    this.#derive = derive;
    this.#timers = timers;
    this.#on = { revoked: () => {}, pending: () => {}, ...on };
  }

  add(code) {
    const key = toBase64Url(code.publisherToken);
    if (this.#pending.has(key) || this.#stopped) return;
    const entry = { code, delay: REVOKE_FIRST_MS, timer: null, socket: null };
    this.#pending.set(key, entry);
    this.#attempt(key, entry);
  }

  get pending() {
    return this.#pending.size;
  }

  async #attempt(key, entry) {
    if (this.#stopped) return;
    const socket = this.#connect(publisherRequest(entry.code, await this.#derive(entry.code)));
    entry.socket = socket;
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      this.#timers.clearTimeout(entry.timer);
      entry.socket = null;
      socket.destroy();
      if (result.code === 4410 || result.status === 410) {
        this.#pending.delete(key);
        this.#on.revoked(entry.code);
        return;
      }
      this.#on.pending(entry.code, classify(result).detail);
      if (this.#stopped) return;
      entry.timer = this.#timers.setTimeout(() => this.#attempt(key, entry), entry.delay);
      entry.delay = Math.min(entry.delay * 2, REVOKE_MAX_MS);
    };
    socket.on('open', () => socket.send('{"t":"replace"}').catch(() => {}));
    socket.on('close', finish);
    entry.timer = this.#timers.setTimeout(() => finish({ error: 'no answer in 15 s' }), REVOKE_TIMEOUT_MS);
  }

  stop() {
    this.#stopped = true;
    for (const entry of this.#pending.values()) {
      this.#timers.clearTimeout(entry.timer);
      entry.socket?.destroy();
    }
  }
}
