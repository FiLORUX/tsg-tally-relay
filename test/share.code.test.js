// The sharer's code and keep file: derivations against the protocol's own
// vectors, the file's format and permissions, its lock, and the refusals that
// keep a second sharer, or a restarted one after a takeover, off the relay.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { promises as fsPromises, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { PassThrough } from 'node:stream';

import { fromHex, toBase64Url, toHex } from '../protocol/bytes.js';
import {
  decodeKeep, defaultKeepPath, derive, encodeKeep, isHost, KeepError, KeepInUseError, lockKeep, makeCode, processIdentity, readKeep, sameCode, updateKeep, writeKeep,
} from '../share/code.js';
import { EXIT, joinBlock, main } from '../share/main.js';
import { draw, modulesOf } from '../share/qr.js';
import { WORDS } from '../share/screen.js';

/** These tests are not about the host's time daemon: the slew check (share/timesync.js) has its own. */
const noSlewCheck = async () => null;

const vectors = JSON.parse(await readFile(new URL('../fixtures/vectors.json', import.meta.url), 'utf8'));
const folder = await mkdtemp(join(tmpdir(), 'tally-share-code-'));
after(() => rm(folder, { recursive: true, force: true }));
let files = 0;
const fresh = () => join(folder, `code-${(files += 1)}.json`);
/** Distinct fixed secrets: the token and the room secret must never coincide. */
const fixed = (byte) => {
  let calls = 0;
  return () => Buffer.alloc(32, (byte * 7 + (calls += 1) * 101) & 0xff);
};

/** A main() whose output is collected. */
async function run(argv, { tty = false, columns = 80, rows = 26 } = {}) {
  const out = new PassThrough();
  const err = new PassThrough();
  let stdout = '';
  let stderr = '';
  out.on('data', (d) => (stdout += d));
  err.on('data', (d) => (stderr += d));
  if (tty) Object.assign(out, { isTTY: true, columns, rows });
  const status = await main({ timeSync: noSlewCheck, argv, env: {}, stdout: out, stderr: err, stdin: null, signals: false, endpoint: { host: '127.0.0.1', port: 9 } });
  // The streams pass their data on in a later tick.
  await new Promise((resolve) => setImmediate(resolve));
  return { status, stdout, stderr };
}

describe('the code', () => {
  test('derives the room, the view hash and the join link as the protocol vectors do', async () => {
    const code = { host: 'tally.thast.live', publisherToken: fromHex(vectors.publisherToken), roomSecret: fromHex(vectors.roomSecret), created: '2026-12-04T00:00:00Z' };
    const derived = await derive(code);
    assert.equal(toHex(derived.roomId), vectors.roomId);
    assert.equal(toHex(derived.viewToken), vectors.viewToken);
    assert.equal(toHex(derived.viewHash), vectors.viewHash);
    assert.equal(derived.link, vectors.joinLink);
  });

  test('is made of two 32-byte secrets for a host a join link can name', () => {
    const code = makeCode('tally.thast.live', { now: new Date('2026-12-04T19:02:14.567Z'), random: fixed(7) });
    assert.equal(code.publisherToken.length, 32);
    assert.equal(code.roomSecret.length, 32);
    assert.equal(code.created, '2026-12-04T19:02:14Z');
    assert.ok(isHost('relay.example.org'));
    for (const bad of ['localhost', 'Tally.thast.live', 'tally.thast.live:443', 'user@evil.example', '', 'a..b']) assert.equal(isHost(bad), false, bad);
    assert.throws(() => makeCode('localhost'), KeepError);
  });

  test('is kept whole, retired codes too, and the room id is never stored', () => {
    const code = makeCode('tally.thast.live', { random: fixed(1) });
    const old = makeCode('relay.example.org', { random: fixed(2) });
    const text = encodeKeep({ code, retired: [old], stopped: { state: 'taken-over', at: '2026-12-04T19:07:00Z', detail: 'close 4409' } });
    assert.equal(/roomId/i.test(text), false);
    const back = decodeKeep(text);
    assert.ok(sameCode(back.code, code));
    assert.ok(sameCode(back.retired[0], old));
    assert.equal(back.retired[0].host, 'relay.example.org');
    assert.deepEqual(back.stopped, { state: 'taken-over', at: '2026-12-04T19:07:00Z', detail: 'close 4409' });
  });

  test('a keep file that is not exactly right is refused, field by field', () => {
    const good = JSON.parse(encodeKeep({ code: makeCode('tally.thast.live', { random: fixed(3) }) }));
    const cases = {
      format: { ...good, format: 2 },
      host: { ...good, host: 'localhost' },
      token: { ...good, publisherToken: `${good.publisherToken.slice(0, -1)}x` },
      secret: { ...good, roomSecret: 'short' },
      created: { ...good, created: 'yesterday' },
      retired: { ...good, retired: [{ host: 'tally.thast.live' }] },
      stopped: { ...good, stopped: { state: 'asleep', at: 'x' } },
    };
    for (const [name, value] of Object.entries(cases)) assert.throws(() => decodeKeep(JSON.stringify(value)), KeepError, name);
    assert.throws(() => decodeKeep('{'), KeepError);
  });

  test('the default file is per user, in the platform\'s state directory', () => {
    assert.equal(defaultKeepPath({ env: { XDG_STATE_HOME: '/state' }, platform: 'linux', home: '/home/op' }), '/state/thast-tally-share/code.json');
    assert.equal(defaultKeepPath({ env: { XDG_STATE_HOME: 'relative' }, platform: 'linux', home: '/home/op' }), '/home/op/.local/state/thast-tally-share/code.json');
    assert.equal(defaultKeepPath({ env: {}, platform: 'darwin', home: '/Users/op' }), '/Users/op/Library/Application Support/thast-tally-share/code.json');
    assert.match(defaultKeepPath({ env: { LOCALAPPDATA: 'C:\\Users\\op\\AppData\\Local' }, platform: 'win32', home: 'C:\\Users\\op' }), /thast-tally-share/);
  });
});

describe('the keep file', () => {
  test('is written whole with mode 0600 and leaves nothing beside it', async () => {
    const path = fresh();
    const first = makeCode('tally.thast.live', { random: fixed(4) });
    await writeKeep(path, { code: first });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const second = makeCode('tally.thast.live', { random: fixed(5) });
    await writeKeep(path, { code: second });
    assert.ok(sameCode((await readKeep(path)).code, second));
    assert.deepEqual((await readdir(folder)).filter((n) => n.includes(`code-${files}.json`) && n !== `code-${files}.json`), []);
  });

  test('is refused when others may read it, unless on Windows, where the folder\'s access list applies', async () => {
    const path = fresh();
    await writeKeep(path, { code: makeCode('tally.thast.live', { random: fixed(6) }) });
    await chmod(path, 0o644);
    await assert.rejects(readKeep(path, { platform: 'linux' }), /mode 644 gives others access; chmod 600/);
    assert.ok(await readKeep(path, { platform: 'win32' }));
  });

  test('is refused through a symbolic link, and when it is not a file', async () => {
    const path = fresh();
    await writeKeep(path, { code: makeCode('tally.thast.live', { random: fixed(8) }) });
    const link = fresh();
    await symlink(path, link);
    await assert.rejects(readKeep(link), /a symbolic link; refused/);
    const dir = fresh();
    await mkdir(dir);
    await assert.rejects(readKeep(dir), KeepError);
    assert.equal(await readKeep(fresh()), null);
  });

  test('is rewritten only while it still holds this sharer\'s code', async () => {
    const path = fresh();
    const own = makeCode('tally.thast.live', { random: fixed(9) });
    await writeKeep(path, { code: own });
    await updateKeep(path, own, (k) => ({ ...k, stopped: { state: 'revoked', at: '2026-12-04T00:00:00Z', detail: '' } }));
    assert.equal((await readKeep(path)).stopped.state, 'revoked');
    const other = makeCode('tally.thast.live', { random: fixed(10) });
    await writeKeep(path, { code: other });
    await assert.rejects(updateKeep(path, own, (k) => k), /holds another code now; not written/);
  });

  test('has one holder: a second lock is refused while the first holder runs, and taken over once it is gone', async () => {
    const path = fresh();
    const release = await lockKeep(path, { pid: 1111, isAlive: () => true });
    await assert.rejects(lockKeep(path, { pid: 2222, isAlive: () => true }), /in use by process 1111/);
    const taken = await lockKeep(path, { pid: 3333, isAlive: () => false });
    assert.match(await readFile(`${path}.lock`, 'utf8'), /^3333 /);
    release();
    assert.match(await readFile(`${path}.lock`, 'utf8'), /^3333 /, 'a release never removes another holder\'s lock');
    taken();
    await assert.rejects(stat(`${path}.lock`));
  });

  test('the lock never exists without its text: a reader between its steps finds it whole or absent', async () => {
    const path = fresh();
    const lockPath = `${path}.lock`;
    const seen = [];
    const look = () => {
      try {
        seen.push(readFileSync(lockPath, 'utf8'));
      } catch {
        seen.push(null);
      }
    };
    // Every step lockKeep takes through the promise API is preceded by a look
    // at FILE.lock, as a second process might take it at that instant.
    const original = { open: fsPromises.open, link: fsPromises.link, unlink: fsPromises.unlink };
    fsPromises.open = async (...args) => {
      look();
      const handle = await original.open(...args);
      const writeFile = handle.writeFile.bind(handle);
      const close = handle.close.bind(handle);
      handle.writeFile = async (...a) => { look(); const r = await writeFile(...a); look(); return r; };
      handle.close = async () => { look(); const r = await close(); look(); return r; };
      return handle;
    };
    fsPromises.link = async (...args) => { look(); const r = await original.link(...args); look(); return r; };
    fsPromises.unlink = async (...args) => { look(); return original.unlink(...args); };
    let release;
    try {
      release = await lockKeep(path, { pid: 1111, identity: { boot: () => 'boot-a', start: () => '500' } });
    } finally {
      Object.assign(fsPromises, original);
    }
    assert.ok(seen.length >= 4, `looked ${seen.length} times`);
    for (const text of seen) assert.ok(text === null || text === '1111 boot-a 500\n', `a reader found ${JSON.stringify(text)}`);
    release();
  });

  test('has exactly one holder when two processes lock the same file at the same instant', async () => {
    // Two real processes, released together from a spin on the wall clock, so
    // the window between creating a lock and writing its text is contested
    // for real. In-process calls cannot reach it: one thread, no overlap.
    // The winner holds the lock until both have reported, so a late starter
    // always meets a live holder.
    const child = `
      import { lockKeep } from ${JSON.stringify(new URL('../share/code.js', import.meta.url).href)};
      const [path, at] = process.argv.slice(1);
      while (Date.now() < Number(at)) { /* spin */ }
      try {
        const release = await lockKeep(path);
        console.log('held');
        process.stdin.resume();
        process.stdin.on('end', () => { release(); process.exit(0); });
      } catch (error) { console.log(error.code ?? 'failed'); process.exit(0); }
    `;
    for (let round = 0; round < 25; round += 1) {
      const path = fresh();
      const at = Date.now() + 200;
      const procs = [0, 1].map(() => spawn(process.execPath, ['--input-type=module', '-e', child, path, String(at)], { stdio: ['pipe', 'pipe', 'inherit'] }));
      const lines = procs.map((proc) => new Promise((resolve, reject) => {
        let out = '';
        proc.stdout.on('data', (chunk) => {
          out += chunk;
          if (out.includes('\n')) resolve(out.trim());
        });
        proc.on('error', reject);
        proc.on('close', () => resolve(out.trim()));
      }));
      const results = await Promise.all(lines);
      const closed = procs.map((proc) => (proc.exitCode === null ? once(proc, 'close') : null));
      for (const proc of procs) proc.stdin.end();
      await Promise.all(closed);
      assert.deepEqual(results.sort(), ['EKEEPINUSE', 'held'], `round ${round}: ${results}`);
    }
  });
});

describe('the lock after a power cut or a kill', () => {
  const identity = (boot, starts) => ({ boot: () => boot, start: (pid) => starts[pid] ?? null });

  test('records the process, its boot and its start time', async () => {
    const path = fresh();
    const release = await lockKeep(path, { pid: 1111, identity: identity('boot-a', { 1111: '500' }) });
    assert.equal(await readFile(`${path}.lock`, 'utf8'), '1111 boot-a 500\n');
    release();
  });

  test('a lock from an earlier boot is taken over, though its process id now runs', async () => {
    const path = fresh();
    await lockKeep(path, { pid: 1, identity: identity('boot-a', { 1: '12' }) });
    const release = await lockKeep(path, { pid: 2222, isAlive: () => true, identity: identity('boot-b', { 1: '12', 2222: '900' }) });
    assert.match(await readFile(`${path}.lock`, 'utf8'), /^2222 boot-b 900/);
    release();
  });

  test('a lock whose process id now runs another process is taken over', async () => {
    const path = fresh();
    await lockKeep(path, { pid: 1111, identity: identity('boot-a', { 1111: '500' }) });
    const release = await lockKeep(path, { pid: 2222, isAlive: () => true, identity: identity('boot-a', { 1111: '777', 2222: '900' }) });
    assert.match(await readFile(`${path}.lock`, 'utf8'), /^2222 /);
    release();
  });

  test('the same process in the same boot holds it: KeepInUseError, naming the holder', async () => {
    const path = fresh();
    const release = await lockKeep(path, { pid: 412, identity: identity('boot-a', { 412: '500' }) });
    await assert.rejects(lockKeep(path, { pid: 2222, isAlive: () => true, identity: identity('boot-a', { 412: '500' }) }),
      (error) => error instanceof KeepInUseError && error.holder === 412 && /in use by process 412/.test(error.message));
    release();
  });

  test('where neither boot nor start can be read, and for a lock of the earlier form, the process id alone decides', async () => {
    const path = fresh();
    await writeFile(`${path}.lock`, '1\n');
    await assert.rejects(lockKeep(path, { pid: 2222, isAlive: () => true, identity: identity(null, {}) }), /in use by process 1/);
    await assert.rejects(lockKeep(path, { pid: 2222, isAlive: () => true }), /in use by process 1/);
    (await lockKeep(path, { pid: 2222, isAlive: () => false, identity: identity(null, {}) }))();
  });

  test('a lock of the earlier form is taken over when its process id now runs a process started after the lock was written', async () => {
    const path = fresh();
    await writeFile(`${path}.lock`, '1\n');
    // Written at 10:00:00; process 1 started at 10:00:05, after a reboot.
    const written = new Date('2026-12-04T10:00:00Z');
    await utimes(`${path}.lock`, written, written);
    const late = { boot: () => 'boot-b', start: () => '12', startedMs: () => written.getTime() + 5000 };
    (await lockKeep(path, { pid: 2222, isAlive: () => true, identity: late }))();
    // A process started within the 2 s margin, or before the lock, is still the holder.
    for (const offsetMs of [-60_000, 0, 1500]) {
      await writeFile(`${path}.lock`, '1\n');
      await utimes(`${path}.lock`, written, written);
      const early = { boot: () => 'boot-b', start: () => '12', startedMs: () => written.getTime() + offsetMs };
      await assert.rejects(lockKeep(path, { pid: 2222, isAlive: () => true, identity: early }), /in use by process 1/, `offset ${offsetMs} ms`);
    }
  });

  test('on this host, a lock of the earlier form left before this boot by an id now held by process 1 is taken over', { skip: (processIdentity.startedMs?.(1) ?? null) === null ? 'no /proc' : false }, async () => {
    const path = fresh();
    await writeFile(`${path}.lock`, '1\n');
    const beforeBoot = new Date(processIdentity.startedMs(1) - 3_600_000);
    await utimes(`${path}.lock`, beforeBoot, beforeBoot);
    (await lockKeep(path, { pid: 2222, isAlive: () => true }))();
  });

  test('on this host a start time reads the same twice', { skip: processIdentity.start(process.pid) === null ? 'no /proc' : false }, () => {
    assert.match(processIdentity.start(process.pid), /^\d+$/);
    assert.equal(processIdentity.start(process.pid), processIdentity.start(process.pid));
  });

  test('a supervisor restart after a power cut starts, though the lock names process 1', { skip: processIdentity.boot() === null ? 'no /proc' : false }, async () => {
    const path = fresh();
    await writeKeep(path, { code: makeCode('tally.thast.live', { random: fixed(12) }) });
    await writeFile(`${path}.lock`, '1 00000000-0000-0000-0000-earlier-boot 5\n');
    const result = await run(['--keep', path, '--new-code']);
    assert.equal(result.status, 0, result.stderr);
  });
});

describe('refusals before any relay connection', () => {
  test('a second sharer on the same keep file stops on this machine', async () => {
    const path = fresh();
    await writeKeep(path, { code: makeCode('tally.thast.live', { random: fixed(11) }) });
    const release = await lockKeep(path, { pid: process.ppid, isAlive: () => true });
    const result = await run(['--keep', path, '--log', '--port', '18900']);
    assert.equal(result.status, EXIT.inUse);
    assert.match(result.stderr, new RegExp(`in use by process ${process.ppid} \\(lock .*\\)\\. Stop that sharer first\\.`));
    const replaced = await run(['--keep', path, '--new-code']);
    assert.equal(replaced.status, EXIT.inUse);
    assert.match(replaced.stderr, new RegExp(`in use by process ${process.ppid} \\(lock .*\\)\\. Press N in that sharer, or stop it first\\.`));
    release();
  });

  test('a second sharer on the same port stops on this machine', async () => {
    const taken = createSocket('udp4');
    taken.bind(0, '127.0.0.1');
    await once(taken, 'listening');
    const { port } = taken.address();
    const result = await run(['--keep', fresh(), '--log', '--bind', '127.0.0.1', '--port', String(port)]);
    taken.close();
    assert.equal(result.status, 3);
    assert.match(result.stderr, new RegExp(`SOURCE FAILED  UDP port ${port}: in use`));
  });

  test('after a takeover the code stays stopped across restarts until --resume or --new-code', async () => {
    const path = fresh();
    await writeKeep(path, { code: makeCode('tally.thast.live', { random: fixed(12) }), stopped: { state: 'taken-over', at: '2026-12-04T19:07:00Z', detail: 'close 4409' } });
    const result = await run(['--keep', path, '--log']);
    assert.equal(result.status, 5);
    assert.match(result.stderr, /share taken over by another sharer of this code \(close 4409\) at 2026-12-04T19:07:00Z\. --resume shares this code again; --new-code makes a new one\./);
    const revoked = fresh();
    await writeKeep(revoked, { code: makeCode('tally.thast.live', { random: fixed(13) }), stopped: { state: 'revoked', at: '2026-12-04T19:07:00Z', detail: 'HTTP 410' } });
    assert.equal((await run(['--keep', revoked, '--log'])).status, 4);
  });

  test('--new-code keeps the old code for revocation and clears a stop', async () => {
    const path = fresh();
    const old = makeCode('tally.thast.live', { random: fixed(14) });
    await writeKeep(path, { code: old, stopped: { state: 'taken-over', at: '2026-12-04T19:07:00Z', detail: '' } });
    const result = await run(['--keep', path, '--new-code']);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /The old code is revoked when the sharer next reaches the relay\./);
    const keep = await readKeep(path);
    assert.ok(!sameCode(keep.code, old));
    assert.ok(sameCode(keep.retired[0], old));
    assert.equal(keep.stopped, null);
    assert.ok(!result.stdout.includes(toBase64Url(keep.code.roomSecret)), 'the new code is shown once the relay accepts it');
  });

  test('a code for another relay is refused, never sent there', async () => {
    const path = fresh();
    await writeKeep(path, { code: makeCode('tally.thast.live', { random: fixed(15) }) });
    const result = await run(['--keep', path, '--log', '--relay', 'relay.example.org']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /holds a code for tally\.thast\.live; --relay names relay\.example\.org/);
  });

  test('--show prints to a terminal only, and never the publisher token', async () => {
    const path = fresh();
    const code = makeCode('tally.thast.live', { random: fixed(16) });
    await writeKeep(path, { code });
    const piped = await run(['--keep', path, '--show']);
    assert.equal(piped.status, 2);
    assert.match(piped.stderr, /--show prints the join link to a terminal only/);
    const shown = await run(['--keep', path, '--show'], { tty: true });
    assert.equal(shown.status, 0);
    assert.ok(shown.stdout.includes((await derive(code)).link));
    assert.ok(!shown.stdout.includes(toBase64Url(code.publisherToken)));
  });

  test('--show states the terminal size as it is, and draws where the code fits without a status row', async () => {
    const path = fresh();
    const code = makeCode('tally.thast.live', { random: fixed(16) });
    await writeKeep(path, { code });
    const narrow = await run(['--keep', path, '--show'], { tty: true, columns: 44, rows: 30 });
    assert.match(narrow.stdout, /QR code needs 45 columns and 23 rows; this terminal has 44 by 30\./);
    const exact = await run(['--keep', path, '--show'], { tty: true, columns: 45, rows: 23 });
    assert.ok(!/QR code needs/.test(exact.stdout), '45 by 23 holds the code when no status row is kept');
    const short = await run(['--keep', path, '--show'], { tty: true, columns: 45, rows: 22 });
    assert.match(short.stdout, /QR code needs 45 columns and 23 rows; this terminal has 45 by 22\./);
  });

  test('at 80 by 24 the link, the privacy line and the keys stay on screen beside the code', async () => {
    const { link } = await derive(makeCode('tally.thast.live', { random: fixed(18) }));
    const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');
    const block = joinBlock(link, 80, 24, { keys: true });
    assert.equal(block.qr, true);
    // What the terminal still shows once the block is printed: its last 23 lines, above the status row.
    const onScreen = block.lines.slice(-23).map(plain);
    for (const line of onScreen) assert.ok(line.length <= 79, `${line.length} columns: ${line}`);
    const beside = onScreen.map((line) => line.slice(45 + 2).trimEnd());
    const at = beside.indexOf('Join link');
    assert.ok(at >= 0, 'the join link is named beside the code');
    let joined = '';
    for (let row = at + 1; beside[row]; row += 1) joined += beside[row];
    assert.equal(joined, link, 'the whole link is beside the code');
    assert.ok(beside.join(' ').replace(/\s+/g, ' ').includes(WORDS.privacy));
    assert.ok(beside.join(' ').replace(/\s+/g, ' ').includes(WORDS.keys));
    // The code itself is unchanged: the same modules with the text beside it.
    assert.deepEqual(modulesOf(block.lines.slice(2).map((line) => line.slice(0, line.indexOf('\x1b[0m') + 4))), modulesOf(draw(link, { columns: 80, rows: 24 }).lines));
    // Without keys (--show) no keys line; where the text cannot be whole, none of it.
    assert.ok(!joinBlock(link, 80, 24).lines.map(plain).join('\n').includes(WORDS.keys));
    const narrow = joinBlock(link, 60, 24, { keys: true }).lines.slice(2).map(plain);
    assert.ok(narrow.every((line) => line.trimEnd().length <= 45), 'no text beside the code at 60 columns');
  });

  test('the join block quotes the footprint of the link, with the status row only where one is kept', async () => {
    const { link } = await derive(makeCode('relay-with-a-rather-long-name.example.org', { random: fixed(17) }));
    assert.match(joinBlock(link, 45, 24).lines.at(-1), /needs 49 columns and 26 rows; this terminal has 45 by 24\./);
    assert.match(joinBlock(link, 45, 24, { reserve: 0 }).lines.at(-1), /needs 49 columns and 25 rows; this terminal has 45 by 24\./);
    assert.equal(joinBlock(link, 49, 26).qr, true);
    assert.equal(joinBlock(link, 49, 25).qr, false);
    assert.equal(joinBlock(link, 49, 25, { reserve: 0 }).qr, true);
  });

  test('the log form refuses a code kept in memory only, since it would never be shown', async () => {
    const result = await run(['--ephemeral', '--log']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /never shows the join link/);
  });
});

await writeFile(join(folder, '.keep'), '');
