// The slew check: chronyd found by its process name, its maxslewrate read
// from its configuration and the files that includes, and the sharer
// refusing to start above the 500 ppm the delay guard allows for.

import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';

import { EXIT, main } from '../share/main.js';
import { CHRONY_DEFAULT_SLEW_PPM, chronySlew, MAX_SLEW_PPM, slewRefusal } from '../share/timesync.js';

/** A file system of `files` (path to text) with /proc entries for `processes` (pid to comm and argv). */
function host(files, processes = {}) {
  const all = { ...files };
  for (const [pid, { comm, argv = [comm] }] of Object.entries(processes)) {
    all[`/proc/${pid}/comm`] = `${comm}\n`;
    all[`/proc/${pid}/cmdline`] = `${argv.join('\0')}\0`;
  }
  const missing = (path) => Object.assign(new Error(`${path}: missing`), { code: 'ENOENT' });
  return {
    readFile: async (path) => {
      if (all[path] === undefined) throw missing(path);
      if (all[path] instanceof Error) throw all[path];
      return all[path];
    },
    readdir: async (folder) => {
      const prefix = `${folder.replace(/\/$/, '')}/`;
      const names = new Set(Object.keys(all).filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length).split('/')[0]));
      if (!names.size) throw missing(folder);
      return [...names];
    },
  };
}

const chronyd = { 1: { comm: 'systemd' }, 712: { comm: 'chronyd', argv: ['/usr/sbin/chronyd', '-F', '1'] } };

describe('the slew check', () => {
  test('passes where chronyd does not run, and off Linux', async () => {
    assert.equal(await chronySlew({ platform: 'linux', io: host({}, { 1: { comm: 'systemd' }, 801: { comm: 'systemd-timesyn' } }) }), null);
    assert.equal(await chronySlew({ platform: 'darwin', io: host({}, chronyd) }), null);
    assert.equal(await chronySlew({ platform: 'win32', io: host({}, chronyd) }), null);
  });

  test('refuses chronyd at its default rate, 83 333 ppm', async () => {
    const io = host({ '/etc/chrony/chrony.conf': 'pool 2.debian.pool.ntp.org iburst\nmakestep 1 3\n' }, chronyd);
    const found = await chronySlew({ platform: 'linux', io });
    assert.deepEqual(found, { pid: 712, config: '/etc/chrony/chrony.conf', ppm: CHRONY_DEFAULT_SLEW_PPM, set: false, error: null });
    assert.equal(slewRefusal(found),
      "chronyd (process 712) slews the clocks at up to 83333 ppm (maxslewrate 83333, its default; /etc/chrony/chrony.conf); the delay guard allows for 500 ppm. 'maxslewrate 500' in /etc/chrony/chrony.conf, then a restart of chronyd, sets the bound.");
  });

  test('passes at 500 ppm or less, wherever it is set; the last setting read applies', async () => {
    const at = (conf, extra = {}) => chronySlew({ platform: 'linux', io: host({ '/etc/chrony.conf': conf, ...extra }, chronyd) });
    assert.equal(await at('maxslewrate 500\n'), null);
    assert.equal(await at('# maxslewrate 9000\nMaxSlewRate 250\n'), null);
    assert.equal((await at('maxslewrate 500\nmaxslewrate 1000\n')).ppm, 1000);
    assert.equal(await at('maxslewrate 1000\nmaxslewrate 400\n'), null);
    // Debian's layout: confdir, then sourcedir files, which cannot set it.
    const debian = { '/etc/chrony/chrony.conf': 'confdir /etc/chrony/conf.d\nsourcedir /etc/chrony/sources.d\n', '/etc/chrony/conf.d/slew.conf': 'maxslewrate 500\n', '/etc/chrony/conf.d/README': 'maxslewrate 9000\n' };
    assert.equal(await chronySlew({ platform: 'linux', io: host(debian, chronyd) }), null);
    // An include pattern.
    const included = { '/etc/chrony.conf': 'include /etc/chrony.d/*.conf\n', '/etc/chrony.d/10-a.conf': 'maxslewrate 9000\n', '/etc/chrony.d/20-b.conf': 'maxslewrate 300\n' };
    assert.equal(await chronySlew({ platform: 'linux', io: host(included, chronyd) }), null);
    assert.equal(MAX_SLEW_PPM, 500);
  });

  test('reads the file chronyd was started with', async () => {
    const io = host({ '/etc/chrony/chrony.conf': 'maxslewrate 500\n', '/srv/chrony.conf': 'maxslewrate 2000\n' }, { 712: { comm: 'chronyd', argv: ['chronyd', '-f', '/srv/chrony.conf'] } });
    assert.deepEqual(await chronySlew({ platform: 'linux', io }), { pid: 712, config: '/srv/chrony.conf', ppm: 2000, set: true, error: null });
  });

  test('refuses when chronyd runs and its configuration cannot be read', async () => {
    const io = host({ '/etc/chrony/chrony.conf': Object.assign(new Error('denied'), { code: 'EACCES' }) }, chronyd);
    const found = await chronySlew({ platform: 'linux', io });
    assert.deepEqual(found, { pid: 712, config: '/etc/chrony/chrony.conf', ppm: null, set: false, error: 'EACCES' });
    assert.match(slewRefusal(found), /^chronyd \(process 712\) runs and \/etc\/chrony\/chrony\.conf cannot be read \(EACCES\): its slew rate is unknown/);
    assert.equal((await chronySlew({ platform: 'linux', io: host({ '/etc/chrony.conf': 'maxslewrate fast\n' }, chronyd) })).error, 'EVALUE');
  });

  test('the sharer stops before anything is kept or sent: exit 2, the reason on standard error', async () => {
    const out = new PassThrough();
    const err = new PassThrough();
    let stderr = '';
    err.on('data', (d) => (stderr += d));
    const found = { pid: 712, config: '/etc/chrony/chrony.conf', ppm: CHRONY_DEFAULT_SLEW_PPM, set: false, error: null };
    let asked = 0;
    const folder = await mkdtemp(join(tmpdir(), 'tally-share-slew-'));
    const keepPath = join(folder, 'code.json');
    const status = await main({
      timeSync: async () => { asked += 1; return found; },
      argv: ['--keep', keepPath, '--log'], env: {}, stdout: out, stderr: err, stdin: null, signals: false, endpoint: { host: '127.0.0.1', port: 9 },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(status, EXIT.usage);
    assert.equal(asked, 1);
    assert.equal(stderr, `${slewRefusal(found)}\n`);
    assert.deepEqual(await readdir(folder), [], 'no keep file and no lock');
    await rm(folder, { recursive: true });
  });

  test('on this host the check runs and gives a verdict', async () => {
    const found = await chronySlew();
    assert.ok(found === null || (found.pid > 0 && typeof found.config === 'string'));
  });
});
