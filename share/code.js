// The share's code and the file that keeps it. A code is made here, and only
// here: two secrets of 32 bytes from the CSPRNG. It is never imported from a
// phone or a join link, so the sharer and an app never share one.
//
// The keep file holds the code, the codes replaced but not yet revoked at the
// relay (whole, since revoking one means connecting as its publisher and
// naming its view hash), and, after a final refusal, a stop marker that keeps
// a restarted sharer from fighting the one that took over. Its format lives on
// in operators' files: fields are only ever added.
//
//   {"format": 1, "host": "tally.thast.live", "publisherToken": "<43>",
//    "roomSecret": "<43>", "created": "2026-12-04T19:02:14Z",
//    "retired": [{"host", "publisherToken", "roomSecret", "created"}],
//    "stopped": {"state": "taken-over" | "revoked" | "refused", "at", "detail"}}
//
// The room id is never stored: it follows from the publisher token.

import { randomBytes } from 'node:crypto';
import { constants as fsc, promises as fs, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { equal, fromBase64Url, toBase64Url } from '../protocol/bytes.js';
import { decodeJoinLink, encodeJoinLink } from '../protocol/codec.js';
import { SECRET_BYTES } from '../protocol/constants.js';
import { roomIdFor, sha256, viewTokenFor } from '../protocol/crypto.js';

export const DEFAULT_HOST = 'tally.thast.live';
export const KEEP_FORMAT = 1;
const MAX_KEEP_BYTES = 256 * 1024;
const NOFOLLOW = fsc.O_NOFOLLOW ?? 0;
const STOP_STATES = Object.freeze(['taken-over', 'revoked', 'refused']);

/** A keep file, lock or option problem: the sharer refuses to start (exit 2). */
export class KeepError extends Error {
  constructor(message) {
    super(message);
    this.code = 'EKEEP';
  }
}

/** The keep file's lock is held by a running sharer (exit 6). */
export class KeepInUseError extends KeepError {
  constructor(path, lockPath, holder) {
    super(`${path}: in use by process ${holder} (lock ${lockPath})`);
    this.code = 'EKEEPINUSE';
    this.holder = holder;
  }
}

/** A relay host a code may name: a lower-case DNS name with a dot, as a join link requires. */
export function isHost(host) {
  return typeof host === 'string' && decodeJoinLink(`https://${host}/j#1.${'A'.repeat(22)}.${'A'.repeat(43)}`) !== null;
}

/** Seconds-precision UTC, as kept and logged. */
export function utc(date) {
  return `${date.toISOString().slice(0, 19)}Z`;
}

export function makeCode(host, { now = new Date(), random = randomBytes } = {}) {
  if (!isHost(host)) throw new KeepError(`${host}: not a relay host name`);
  return {
    host,
    publisherToken: new Uint8Array(random(SECRET_BYTES)),
    roomSecret: new Uint8Array(random(SECRET_BYTES)),
    created: utc(now),
  };
}

export function sameCode(a, b) {
  return Boolean(a && b) && a.host === b.host && equal(a.publisherToken, b.publisherToken) && equal(a.roomSecret, b.roomSecret);
}

/**
 * What follows from a code: its room, the hash of what its viewers show the
 * relay (the publisher's X-Tally-View) and the join link.
 */
export async function derive(code) {
  const roomId = await roomIdFor(code.publisherToken);
  const viewToken = await viewTokenFor(code.roomSecret, roomId);
  return {
    roomId,
    viewToken,
    viewHash: await sha256(viewToken),
    link: encodeJoinLink({ host: code.host, roomId, roomSecret: code.roomSecret }),
  };
}

function writeCode(code) {
  return { host: code.host, publisherToken: toBase64Url(code.publisherToken), roomSecret: toBase64Url(code.roomSecret), created: code.created };
}

function readCode(value, where) {
  if (!value || typeof value !== 'object') throw new KeepError(`${where}: not a kept code`);
  const field = (name, ok) => {
    if (!ok) throw new KeepError(`${where}: field ${name} missing or malformed`);
  };
  field('host', isHost(value.host));
  const publisherToken = fromBase64Url(value.publisherToken, SECRET_BYTES);
  field('publisherToken', publisherToken);
  const roomSecret = fromBase64Url(value.roomSecret, SECRET_BYTES);
  field('roomSecret', roomSecret);
  field('created', typeof value.created === 'string' && !Number.isNaN(Date.parse(value.created)));
  return { host: value.host, publisherToken, roomSecret, created: value.created };
}

export function encodeKeep({ code, retired = [], stopped = null }) {
  const out = { format: KEEP_FORMAT, ...writeCode(code), retired: retired.map(writeCode) };
  if (stopped) out.stopped = stopped;
  return `${JSON.stringify(out, null, 1)}\n`;
}

export function decodeKeep(text, where = 'keep file') {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new KeepError(`${where}: not JSON`);
  }
  if (value?.format !== KEEP_FORMAT) throw new KeepError(`${where}: format ${value?.format} not supported (supported: ${KEEP_FORMAT})`);
  const code = readCode(value, where);
  if (!Array.isArray(value.retired)) throw new KeepError(`${where}: field retired missing or malformed`);
  const retired = value.retired.map((r, i) => readCode(r, `${where}, retired code ${i + 1}`));
  let stopped = null;
  if (value.stopped !== undefined) {
    const s = value.stopped;
    if (!STOP_STATES.includes(s?.state) || typeof s.at !== 'string') throw new KeepError(`${where}: field stopped malformed`);
    stopped = { state: s.state, at: s.at, detail: typeof s.detail === 'string' ? s.detail : '' };
  }
  return { code, retired, stopped };
}

/** The keep file used without --keep: per user, in the platform's state directory. */
export function defaultKeepPath({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'thast-tally-share', 'code.json');
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'thast-tally-share', 'code.json');
  // The XDG base directory specification: a relative value is ignored.
  const state = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : join(home, '.local', 'state');
  return join(state, 'thast-tally-share', 'code.json');
}

/**
 * Reads a keep file: `{code, retired, stopped, owner}`, or null when there is
 * none. Refused: a symbolic link, anything but a regular file, and (except on
 * Windows, where the folder's access control list is relied on) any
 * permission for group or others.
 */
export async function readKeep(path, { platform = process.platform } = {}) {
  let handle;
  try {
    handle = await fs.open(path, fsc.O_RDONLY | NOFOLLOW);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') throw new KeepError(`${path}: a symbolic link; refused`);
    throw new KeepError(`${path}: cannot be read (${error.code})`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new KeepError(`${path}: not a regular file`);
    if (platform !== 'win32' && stat.mode & 0o077) {
      throw new KeepError(`${path}: mode ${(stat.mode & 0o777).toString(8)} gives others access; chmod 600 ${path}`);
    }
    if (stat.size > MAX_KEEP_BYTES) throw new KeepError(`${path}: ${stat.size} bytes, not a keep file`);
    const keep = decodeKeep(await handle.readFile('utf8'), path);
    return { ...keep, owner: { uid: stat.uid, gid: stat.gid } };
  } finally {
    await handle.close();
  }
}

/**
 * Writes a keep file whole: a new file beside it, mode 0600, created
 * exclusively and never through a link, written and synced, then renamed
 * over the old one and the folder synced. Run as root on a file someone else
 * owns (a service's), the new file keeps that owner.
 */
export async function writeKeep(path, keep, { owner = null } = {}) {
  const dir = dirname(path);
  const temporary = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await fs.open(temporary, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | NOFOLLOW, 0o600);
  } catch (error) {
    throw new KeepError(`${dir}: cannot write the keep file (${error.code})`);
  }
  try {
    await handle.writeFile(encodeKeep(keep));
    if (owner && process.getuid?.() === 0 && (owner.uid !== 0 || owner.gid !== 0)) await handle.chown(owner.uid, owner.gid);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(temporary, path);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error instanceof KeepError ? error : new KeepError(`${path}: cannot be written (${error.code})`);
  }
  await syncFolder(dir);
}

async function syncFolder(dir) {
  let handle;
  try {
    handle = await fs.open(dir, fsc.O_RDONLY);
    await handle.sync();
  } catch {
    // Not every platform syncs a folder (Windows); the rename stands.
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Creates the folder of the default keep file, private to its user. */
export async function ensureFolder(path) {
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
}

/**
 * Re-reads the file and writes `change(keep)`, but only while the file still
 * holds `own`: a running sharer never overwrites a code someone else wrote.
 */
export async function updateKeep(path, own, change) {
  const current = await readKeep(path);
  if (!current) throw new KeepError(`${path}: removed while the sharer ran; not written`);
  if (!sameCode(current.code, own)) throw new KeepError(`${path}: holds another code now; not written`);
  const next = change(current);
  await writeKeep(path, next, { owner: current.owner });
  return next;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * What tells a process apart from a later one given the same id: the boot
 * (Linux's boot_id) and the process's start time in clock ticks since boot
 * (field 22 of /proc/PID/stat, read after the last ')' since the command
 * name may hold spaces). Each is null where /proc is absent.
 */
export const processIdentity = Object.freeze({
  boot() {
    try {
      return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
    } catch {
      return null;
    }
  },
  start(pid) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
    } catch {
      return null;
    }
  },
  /**
   * The wall-clock instant the process started, in milliseconds: the boot
   * time (btime in /proc/stat, whole seconds) plus the start time in clock
   * ticks, which Linux reports to user space at 100 per second (USER_HZ) on
   * every architecture. Accurate to about 1 s; null where /proc is absent.
   */
  startedMs(pid) {
    try {
      const btime = /^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'));
      const ticks = processIdentity.start(pid);
      if (!btime || ticks === null) return null;
      return Number(btime[1]) * 1000 + Number(ticks) * 10;
    } catch {
      return null;
    }
  },
});

/**
 * Margin on the comparison of a process's start with its lock's write time:
 * btime is in whole seconds, so a holder that wrote its lock at once may
 * appear to have started up to 1 s after it.
 */
const START_SLACK_MS = 2000;

/*
 * Keep-file faults read '<path>: <fault>', a fragment without a full stop;
 * a text of more than one sentence ends with one.
 */

/** `PID BOOT START`, `-` for what cannot be read; a lock of the earlier form holds the id alone. */
function parseLock(text) {
  const [pid, boot, start] = text.trim().split(/\s+/);
  const known = (value) => (value && value !== '-' ? value : null);
  return { pid: Number.parseInt(pid, 10), boot: known(boot), start: known(start) };
}

/**
 * Whether the process a lock names still runs. After a power cut or a kill
 * the lock stays, and its id may belong to another process by the next
 * start, most likely at boot: a lock from another boot, or whose id now
 * runs a process started at another time, is stale. Where neither can be
 * read, the id alone decides. A lock that records no start time (the
 * earlier form, PID alone, written by every sharer before the start time was
 * added) is stale when the process now holding its id started more than
 * START_SLACK_MS after the lock was written: the writer must have run first.
 * This is the case after a reboot, where the id is most often 1. It is not
 * applied to a lock that records a start time, which the exact tick
 * comparison decides, because it rests on the wall clock: a forward step of
 * the wall clock moves btime and could make a live holder look late.
 */
function holderRuns(held, isAlive, identity, lockWrittenMs) {
  const boot = identity.boot();
  if (held.boot && boot && held.boot !== boot) return false;
  if (!isAlive(held.pid)) return false;
  if (!held.start && lockWrittenMs !== null) {
    const started = identity.startedMs?.(held.pid) ?? null;
    if (started !== null && started > lockWrittenMs + START_SLACK_MS) return false;
  }
  const start = identity.start(held.pid);
  return !(held.start && start && held.start !== start);
}

/**
 * Takes the keep file's lock: FILE.lock, created exclusively, holding this
 * process's id, boot and start time. A second sharer, or --new-code, on the
 * same file stops here, before any relay connection, with KeepInUseError.
 * A lock left by a process that no longer runs is taken over. Returns a
 * release function.
 */
export async function lockKeep(path, { pid = process.pid, isAlive = alive, identity = processIdentity } = {}) {
  const lockPath = `${path}.lock`;
  const scratchPath = `${lockPath}.${pid}.tmp`;
  const text = `${pid} ${identity.boot() ?? '-'} ${identity.start(pid) ?? '-'}\n`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // The text is complete before the lock exists: written to a private
      // file in the same folder, then linked to FILE.lock. link() fails
      // with EEXIST atomically, so no reader ever finds an empty lock and
      // takes it for a stale one.
      await fs.unlink(scratchPath).catch(() => {});
      const handle = await fs.open(scratchPath, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | NOFOLLOW, 0o600);
      try {
        await handle.writeFile(text);
      } finally {
        await handle.close();
      }
      try {
        await fs.link(scratchPath, lockPath);
      } finally {
        await fs.unlink(scratchPath).catch(() => {});
      }
      return () => {
        try {
          if (readFileSync(lockPath, 'utf8') === text) unlinkSync(lockPath);
        } catch {
          // Already gone.
        }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw new KeepError(`${lockPath}: cannot be created (${error.code})`);
    }
    let held = null;
    let inode = null;
    let writtenMs = null;
    try {
      const stat = await fs.lstat(lockPath);
      inode = stat.ino;
      writtenMs = stat.mtimeMs;
      held = parseLock(await fs.readFile(lockPath, 'utf8'));
    } catch {
      continue;
    }
    if (Number.isInteger(held.pid) && held.pid > 0 && held.pid !== pid && holderRuns(held, isAlive, identity, writtenMs)) {
      throw new KeepInUseError(path, lockPath, held.pid);
    }
    try {
      // Removed only if it is still the lock just read.
      if ((await fs.lstat(lockPath)).ino === inode) await fs.unlink(lockPath);
    } catch {
      // Taken or removed meanwhile; try again.
    }
  }
  throw new KeepError(`${lockPath}: cannot be taken`);
}
