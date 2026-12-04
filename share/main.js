// The headless sharer: a TSL UMD 5.0 source published through the relay as
// the iPhone app publishes, for crews on mobile data. Order matters: the
// keep file's lock, the code and the source port are taken before the relay
// is contacted, so a second sharer on the same file or port stops on this
// machine and never takes over the first.

import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

import { parseArgs, USAGE, UsageError } from './args.js';
import { bootClock, SharerClock } from './clock.js';
import {
  DEFAULT_HOST, derive, ensureFolder, KeepError, KeepInUseError, lockKeep, makeCode, readKeep, sameCode, updateKeep, utc, writeKeep, defaultKeepPath,
} from './code.js';
import { Engine } from './engine.js';
import { RelayLink, Revoker } from './link.js';
import { isLocalAddress, listen, listeningAddresses, SourceError } from './listen.js';
import { draw, encode, footprint, needed } from './qr.js';
import { describe, eventWords, LogScreen, tallyLine, TerminalScreen, WORDS } from './screen.js';
import { TslSource } from './source.js';
import { chronySlew, slewRefusal } from './timesync.js';
import { Mapping } from './tsl.js';
import { commit, VERSION } from './version.js';
import { connect as openSocket } from './ws.js';

export const EXIT = Object.freeze({ stopped: 0, internal: 1, usage: 2, source: 3, code: 4, takenOver: 5, inUse: 6, relayFault: 7 });

/**
 * The final states in the app's words (RelaySockets.swift, RelayRefusal):
 * the keep file records `refused` for all four codes, and the words come
 * from the status or close code it carries.
 */
function finalWords({ state, detail }) {
  if (state === 'taken-over') return 'SHARE TAKEN OVER';
  if (state === 'revoked') return 'CODE REVOKED';
  return /^HTTP 40[01]$/.test(detail) ? 'INVALID CODE' : 'CODE MISMATCH';
}

/** A recorded stop, for the restart refusal and --show. */
function stopText(stopped) {
  return stopped.state === 'taken-over' ? 'share taken over by another sharer of this code' : finalWords(stopped).toLowerCase();
}

/** What must be undone on every way out, a crash included: the terminal mode, the lock. */
const cleanups = new Set();

export function cleanup() {
  for (const undo of [...cleanups]) {
    cleanups.delete(undo);
    try {
      undo();
    } catch {
      // Each undo is attempted; none may stop the others.
    }
  }
}

/** With no packet accepted since the start for this long, a line says so. */
export const NO_PACKET_MS = 10_000;

/** How long event lines are held after the code is drawn, so none scrolls it before a phone scans it. */
export const CODE_HOLD_MS = 30_000;

/** Columns kept between the code and the text beside it, and the least width that text is given. */
const SIDE_GAP = 2;
const SIDE_MIN = 24;

/** `text` in lines of at most `width` characters: at spaces where it can, else hard. */
function wrap(text, width) {
  const out = [];
  let line = '';
  for (const word of text.split(' ')) {
    let rest = word;
    while (rest.length > width) {
      if (line) out.push(line);
      line = '';
      out.push(rest.slice(0, width));
      rest = rest.slice(width);
    }
    if (!line) line = rest;
    else if (line.length + 1 + rest.length <= width) line += ` ${rest}`;
    else {
      out.push(line);
      line = rest;
    }
  }
  if (line) out.push(line);
  return out;
}

/**
 * The join link and its QR code, for a terminal of `columns` by `rows`:
 * `{lines, qr}`, `qr` true when drawn. `reserve` rows stay free below (the
 * status line). The link and the privacy line come first, whole, so they
 * can be copied from the scrollback. The code takes the whole height of an
 * 80 by 24 terminal, which scrolls those lines off as it is drawn, so the
 * link, the privacy line and, with `keys`, the keys are repeated beside the
 * code where the width allows.
 */
export function joinBlock(link, columns, rows, { reserve = 1, keys = false } = {}) {
  const out = [`Join link  ${link}`, `           ${WORDS.privacy}`];
  const qr = draw(link, { columns, rows, reserve });
  if (!qr) {
    const need = needed(link, reserve);
    out.push(`           QR code needs ${need.columns} columns and ${need.rows} rows; this terminal has ${columns} by ${rows}.`);
    return { lines: out, qr: false };
  }
  // The last column is left empty: a line that fills it wraps early on some terminals.
  const width = columns - footprint(encode(link, qr.level).size).columns - SIDE_GAP - 1;
  let side = [];
  if (width >= SIDE_MIN) {
    side = ['Join link', ...wrap(link, width), '', ...wrap(WORDS.privacy, width)];
    const withKeys = [...side, '', 'Keys', ...wrap(WORDS.keys, width)];
    if (keys && withKeys.length <= qr.lines.length - 1) side = withKeys;
    // All of it or none of it: a link cut short is worse than none beside the code.
    if (side.length > qr.lines.length - 1) side = [];
  }
  // Beside the code from its second row, below the top of its quiet zone.
  qr.lines.forEach((line, row) => {
    const text = side[row - 1];
    out.push(row >= 1 && text ? `${line}${' '.repeat(SIDE_GAP)}${text}` : line);
  });
  return { lines: out, qr: true };
}

function stoppedRefusal(path, stopped) {
  const detail = stopped.detail ? ` (${stopped.detail})` : '';
  const way = stopped.state === 'revoked' ? '--new-code makes a new code.' : '--resume shares this code again; --new-code makes a new one.';
  return `${path}: ${stopText(stopped)}${detail} at ${stopped.at}. ${way}`;
}

const stoppedExit = (stopped) => (stopped.state === 'taken-over' ? EXIT.takenOver : EXIT.code);

/**
 * Runs the sharer; resolves with the exit status. `endpoint` (`{host, port}`,
 * plain ws) is for the tests and is reachable from no option or variable.
 */
export async function main(io = {}) {
  const {
    argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, stdin = process.stdin,
    platform = process.platform, endpoint = null, signals = true, control = null, tuning = {}, timeSync = chronySlew,
  } = io;
  const fail = (text, status) => {
    stderr.write(`${text}\n`);
    return status;
  };
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) return fail(`${error.message}. --help lists the options.`, EXIT.usage);
    throw error;
  }
  if (options.help) {
    stdout.write(USAGE);
    return EXIT.stopped;
  }
  if (options.version) {
    const sha = commit();
    stdout.write(`thast-tally-share ${VERSION}${sha ? `, commit ${sha}` : ''}, Node.js ${process.versions.node}\n`);
    return EXIT.stopped;
  }
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    return fail('NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks and would hand the publisher token to any interceptor; unset it.', EXIT.usage);
  }
  const keepPath = options.ephemeral ? null : resolve(options.keep ?? defaultKeepPath({ env, platform }));
  try {
    if (options.show) return await show({ keepPath, stdout, platform, fail });
    if (options.newCode) return await newCode({ options, keepPath, stdout, platform, fail });
  } catch (error) {
    if (error instanceof KeepError) return fail(error.message, EXIT.usage);
    throw error;
  }
  return run({ options, keepPath, env, stdout, stderr, stdin, platform, endpoint, signals, control, tuning, timeSync, fail });
}

/** --show: the kept code's join link and QR code, to a terminal only. Never the publisher token. */
async function show({ keepPath, stdout, platform, fail }) {
  if (!stdout.isTTY) return fail('--show prints the join link to a terminal only.', EXIT.usage);
  const keep = await readKeep(keepPath, { platform });
  if (!keep) return fail(`${keepPath}: no code kept.`, EXIT.usage);
  const { link } = await derive(keep.code);
  const { lines } = joinBlock(link, stdout.columns || 80, (stdout.rows || 24), { reserve: 0 });
  lines.push(`Code       ${keepPath}, created ${keep.code.created.slice(0, 10)}`);
  if (keep.stopped) lines.push(`Stopped    ${stopText(keep.stopped)}${keep.stopped.detail ? ` (${keep.stopped.detail})` : ''} at ${keep.stopped.at}`);
  stdout.write(`${lines.join('\n')}\n`);
  return EXIT.stopped;
}

/** --new-code: refused while a sharer holds the file, so the file has one writer. */
async function newCode({ options, keepPath, stdout, platform, fail }) {
  if (!options.keep) await ensureFolder(keepPath);
  let release;
  try {
    release = await lockKeep(keepPath);
  } catch (error) {
    if (error instanceof KeepInUseError) return fail(`${error.message}. Press N in that sharer, or stop it first.`, EXIT.inUse);
    if (error instanceof KeepError) return fail(`${error.message}.`, EXIT.usage);
    throw error;
  }
  try {
    const keep = await readKeep(keepPath, { platform });
    const code = makeCode(options.relay ?? keep?.code.host ?? DEFAULT_HOST);
    await writeKeep(keepPath, { code, retired: keep ? [...keep.retired, keep.code] : [], stopped: null }, { owner: keep?.owner });
    stdout.write(keep
      ? `New code kept in ${keepPath}. The old code is revoked when the sharer next reaches the relay.\n`
      : `New code kept in ${keepPath}.\n`);
    return EXIT.stopped;
  } finally {
    release();
  }
}

async function run({ options, keepPath, env, stdout, stderr, stdin, platform, endpoint, signals, control, tuning, timeSync, fail }) {
  const form = options.log || !stdout.isTTY ? 'log' : 'terminal';
  if (form === 'log' && options.ephemeral) {
    return fail('The log form never shows the join link, and --ephemeral keeps no code to show later. Drop --ephemeral; --show prints the kept code.', EXIT.usage);
  }
  // The slew bound every published age rests on (timesync.js): checked
  // before anything is kept or sent, and a configuration fault, so exit 2.
  const slew = await timeSync({ platform });
  if (slew) return fail(slewRefusal(slew), EXIT.usage);

  // 1. The keep file and its lock.
  let release = () => {};
  let keep;
  let firstStart = false;
  try {
    if (keepPath) {
      if (!options.keep) await ensureFolder(keepPath);
      release = await lockKeep(keepPath);
      keep = await readKeep(keepPath, { platform });
      if (keep && options.relay && options.relay !== keep.code.host) {
        throw new KeepError(`${keepPath}: holds a code for ${keep.code.host}; --relay names ${options.relay}. --new-code --relay ${options.relay} replaces it.`);
      }
      if (keep?.stopped && !options.resume) {
        release();
        return fail(stoppedRefusal(keepPath, keep.stopped), stoppedExit(keep.stopped));
      }
      if (!keep) {
        keep = { code: makeCode(options.relay ?? DEFAULT_HOST), retired: [], stopped: null };
        firstStart = true;
        await writeKeep(keepPath, keep);
      } else if (keep.stopped) {
        keep = { ...keep, stopped: null };
        await writeKeep(keepPath, keep, { owner: keep.owner });
      }
    } else {
      keep = { code: makeCode(options.relay ?? DEFAULT_HOST), retired: [], stopped: null };
    }
  } catch (error) {
    release();
    if (error instanceof KeepInUseError) return fail(`${error.message}. Stop that sharer first.`, EXIT.inUse);
    if (error instanceof KeepError) return fail(error.message, EXIT.usage);
    throw error;
  }
  cleanups.add(release);
  let current = keep.code;
  let derived = await derive(current);
  let retiredInMemory = [];

  // 2. The source port, UDP and TCP.
  const clock = new SharerClock({ boot: bootClock() });
  const source = new TslSource({
    mapping: options.swap ? Mapping.swapped(options.lamp) : new Mapping({ lamp: options.lamp }),
    allowed: options.from,
    names: options.names,
  });
  let onEngineEvent = () => {};
  const { codeHoldMs = CODE_HOLD_MS, noPacketMs = NO_PACKET_MS, ...engineTuning } = tuning;
  const engine = new Engine({ clock, source, random: (n) => new Uint8Array(randomBytes(n)), onEvent: (event) => onEngineEvent(event), ...engineTuning });
  let finish = () => {};
  let listeners;
  try {
    listeners = await listen({
      port: options.port,
      bind: options.bind ?? '0.0.0.0',
      engine,
      allowed: options.from,
      onFailure: (error) => finish(EXIT.source, ['SOURCE FAILED', error.message], { event: 'source-failed', fields: { detail: error.message } }),
    });
  } catch (error) {
    cleanup();
    if (error instanceof SourceError) return fail(`SOURCE FAILED  ${error.message}`, EXIT.source);
    throw error;
  }

  // 3. The screen.
  stdout.on?.('error', () => {});
  const screen = form === 'terminal' ? new TerminalScreen(stdout, { colour: !env.NO_COLOR }) : new LogScreen(stdout);
  const say = (event) => {
    const words = eventWords(event);
    if (words) screen.event(words, new Date());
  };
  const addresses = listeningAddresses(options.bind);
  const keys = form === 'terminal' && Boolean(stdin?.isTTY);
  if (form === 'terminal') {
    let sourceLine = `Source     TSL UMD 5.0, UDP and TCP port ${options.port}, ${addresses.length ? addresses.join(', ') : 'no external IPv4 address'}`;
    if (options.from) sourceLine += `; from ${[...options.from].join(', ')} only`;
    const lines = [
      sourceLine,
      tallyLine(options),
      `Relay      ${current.host}`,
      keepPath ? `Code       kept in ${keepPath}, created ${current.created.slice(0, 10)}` : 'Code       in memory, ends with this process',
    ];
    if (keys) lines.push(`Keys       ${WORDS.keys}`);
    screen.print(lines);
  } else {
    const sha = commit();
    screen.write(new Date(), 'start', {
      version: VERSION, commit: sha ?? '-', node: process.versions.node, port: options.port, addresses: addresses.join(',') || '-',
      from: options.from ? [...options.from].join(',') : '-', lamp: options.lamp, swap: options.swap ? 1 : 0, names: options.names ? 1 : 0,
      relay: current.host, keep: keepPath, created: current.created.slice(0, 10),
    });
    // The log form never shows the code: a new one says where it is.
    if (firstStart) say({ type: 'code-kept' });
  }
  for (const address of addresses) if (!isLocalAddress(address)) say({ type: 'public', address, port: options.port });

  // 4. The relay.
  const connect = endpoint
    ? (request) => openSocket({ ...request, host: endpoint.host, port: endpoint.port, secure: false })
    : (request) => openSocket(request);
  let shown = false;
  let prompt = null;
  let promptTimer = null;
  let finishing = null;
  const showCode = () => {
    if (form !== 'terminal') return;
    const block = joinBlock(derived.link, screen.columns, screen.rows, { keys });
    screen.print(block.lines);
    if (block.qr) screen.hold(codeHoldMs);
  };
  const startedAt = clock.now();
  let hinted = false;
  const refresh = () => {
    if (finishing) return;
    const now = clock.now();
    const padMs = engine.padAt(now);
    const model = {
      relay: link.status,
      shown,
      prompt,
      viewers: engine.viewers,
      paused: engine.viewers !== null && engine.silent(now),
      challengeAgeMs: engine.lastChallengeAt === null ? null : now - engine.lastChallengeAt,
      // Ages as the viewers compute them: with the pad the table carries.
      source: { heard: source.heardAt !== null, ...source.stats(now, padMs), padMs, settleLeftMs: engine.settleLeftMs(now) },
    };
    // Keyed on packets accepted since the start: a halt or a stall discards
    // the table, which leaves it unheard while packets go on arriving.
    if (source.packets === 0 && !hinted && now - startedAt >= noPacketMs) {
      hinted = true;
      say({ type: 'no-packet', port: options.port });
    }
    const described = describe(model);
    if (form === 'terminal') screen.status(described.parts);
    else screen.status(described, new Date(), now);
  };

  const pendingSaid = new Map();
  const report = (error) => finish(EXIT.internal, ['INTERNAL ERROR', error?.code ?? error?.name ?? 'unknown'], { event: 'internal', fields: { error: error?.code ?? error?.name ?? 'unknown' } });
  const keepUpdate = async (change) => {
    if (!keepPath) return;
    try {
      await updateKeep(keepPath, current, change);
    } catch (error) {
      if (!(error instanceof KeepError)) throw error;
      // Someone else wrote the file: this sharer is no longer its owner.
      stderr.write(`${error.message}\n`);
      finish(EXIT.usage, ['KEEP FILE CHANGED', 'not written'], { event: 'keep-changed', fields: {} });
    }
  };

  const link = new RelayLink({
    engine,
    connect,
    on: {
      accepted: () => {
        if (!shown) {
          shown = true;
          showCode();
        }
        refresh();
      },
      final: (verdict) => {
        const status = verdict.final === 'taken-over' ? EXIT.takenOver : EXIT.code;
        const words = finalWords({ state: verdict.final, detail: verdict.detail });
        keepUpdate((k) => ({ ...k, stopped: { state: verdict.final, at: utc(new Date()), detail: verdict.detail } }))
          .finally(() => finish(status, [words, verdict.detail], { event: verdict.final === 'refused' ? 'code-refused' : verdict.final, fields: { detail: verdict.detail } }));
      },
      fault: (text) => finish(EXIT.relayFault, ['RELAY FAULT', text], { event: 'fault', fields: { detail: 'close 4400' } }),
      status: () => refresh(),
    },
  });
  const revoker = new Revoker({
    connect,
    derive,
    on: {
      revoked: (code) => {
        retiredInMemory = retiredInMemory.filter((r) => !sameCode(r, code));
        // Said once the keep file no longer lists it, so the line and the file agree.
        keepUpdate((k) => ({ ...k, retired: k.retired.filter((r) => !sameCode(r, code)) }))
          .then(() => say({ type: 'revoked', created: code.created }))
          .catch(report);
      },
      pending: (code, detail) => {
        const key = code.created + code.host;
        if (pendingSaid.get(key) === detail) return;
        pendingSaid.set(key, detail);
        say({ type: 'revocation-pending', detail });
      },
    },
  });

  onEngineEvent = (event) => {
    if (event.type === 'fatal') {
      report(event.error);
      return;
    }
    // A sender's refusals: the first, then at 10, 100, 1000 and so on.
    if (event.type === 'refused' && !(event.first || /^10+$/.test(String(event.count)))) return;
    say(event);
    if (event.type !== 'sender') refresh();
  };

  async function replaceCode() {
    const old = current;
    const fresh = makeCode(old.host);
    if (keepPath) await updateKeep(keepPath, old, (k) => ({ code: fresh, retired: [...k.retired, k.code], stopped: null }));
    else retiredInMemory.push(old);
    current = fresh;
    derived = await derive(fresh);
    shown = false;
    say({ type: 'new-code' });
    engine.useCode({ roomSecret: fresh.roomSecret, roomId: derived.roomId });
    // The old code's socket is let go before its revocation connects, so the
    // relay's 4409 to it reaches nothing.
    link.use(fresh, derived);
    revoker.add(old);
  }

  // 5. Keys and signals.
  const key = (byte) => {
    if (byte === 0x03 || byte === 0x1c) {
      finish(EXIT.stopped, ['STOPPED'], { event: 'stopped', fields: { by: 'key' } });
      return;
    }
    if (prompt) {
      clearTimeout(promptTimer);
      prompt = null;
      if (byte === 0x59 || byte === 0x79) replaceCode().catch(report);
      refresh();
      return;
    }
    if (byte === 0x4e || byte === 0x6e) {
      prompt = 'new-code';
      promptTimer = setTimeout(() => {
        prompt = null;
        refresh();
      }, 10_000);
      refresh();
    } else if ((byte === 0x43 || byte === 0x63) && shown) {
      showCode();
    }
  };
  if (keys) {
    stdin.setRawMode(true);
    cleanups.add(() => {
      stdin.setRawMode(false);
      stdin.pause();
    });
    stdin.on('data', (chunk) => {
      for (const byte of chunk) key(byte);
    });
    stdin.resume();
  }
  const handlers = {};
  if (signals) {
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      handlers[name] = () => finish(EXIT.stopped, ['STOPPED'], { event: 'stopped', fields: { signal: name } });
      process.on(name, handlers[name]);
    }
  }

  // 6. Start.
  let resolveDone;
  const done = new Promise((resolveExit) => {
    resolveDone = resolveExit;
  });
  const refreshTimer = setInterval(refresh, form === 'terminal' ? 250 : 1000);
  finish = (status, parts, final) => {
    if (finishing) return finishing;
    finishing = (async () => {
      clearInterval(refreshTimer);
      clearTimeout(promptTimer);
      revoker.stop();
      await link.stop();
      listeners.close();
      for (const [name, handler] of Object.entries(handlers)) process.off(name, handler);
      cleanup();
      if (form === 'terminal') screen.end(parts.filter(Boolean).map((text) => ({ text })));
      else screen.write(new Date(), final.event, { ...final.fields, exit: status });
      resolveDone(status);
      return status;
    })().catch((error) => {
      cleanup();
      resolveDone(EXIT.internal);
      return error;
    });
    return finishing;
  };
  if (control) {
    // For the tests: the keys and a stop, without a terminal or a signal.
    control.key = key;
    control.stop = () => finish(EXIT.stopped, ['STOPPED'], { event: 'stopped', fields: { by: 'control' } });
    // A lost socket: let it go and connect again, in the same session.
    control.reconnect = () => link.use(current, derived);
  }
  engine.useCode({ roomSecret: current.roomSecret, roomId: derived.roomId });
  engine.startTicks();
  link.use(current, derived);
  for (const old of keep.retired) revoker.add(old);
  refresh();
  return done;
}
