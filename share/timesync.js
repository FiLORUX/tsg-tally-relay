// The slew bound the delay guard rests on, checked on this host. A viewer
// charges 200 ppm for two free-running clocks, and every age carries
// AGE_PAD_MS for a time daemon disciplining the sharer's monotonic clock at
// up to 500 ppm (engine.js). chronyd slews faster: its maxslewrate defaults
// to 83 333 ppm, and a sub-second correction at that rate, after a late
// network start for example, places confirmations up to the correction too
// recent at the viewers with no halt to find. The sharer therefore refuses
// to start while chronyd runs without a maxslewrate of 500 or less.
//
// Linux only, and chronyd only: it is found by its process name in /proc,
// its configuration file by its -f option or the packaged defaults, and the
// files that file includes (include, confdir). The last maxslewrate read
// applies, as in chronyd.

import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const MAX_SLEW_PPM = 500;
/** chronyd's maxslewrate when its configuration sets none. */
export const CHRONY_DEFAULT_SLEW_PPM = 83_333;
const DEFAULT_CONFIGS = ['/etc/chrony/chrony.conf', '/etc/chrony.conf'];

/** `text` without comments, as directive and arguments: chronyd's comment marks are ! ; # %. */
function directives(text) {
  const out = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || '!;#%'.includes(line[0])) continue;
    const [name, ...args] = line.split(/\s+/);
    out.push({ name: name.toLowerCase(), args });
  }
  return out;
}

/** The files a pattern names; `*` and `?` in the last component only, as in the packaged configurations. */
async function expand(pattern, io) {
  const name = basename(pattern);
  if (!/[*?]/.test(name)) return [pattern];
  if (/[*?[]/.test(dirname(pattern))) throw Object.assign(new Error(`${pattern}: a pattern in a folder name`), { code: 'EPATTERN' });
  const matcher = new RegExp(`^${name.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  let names;
  try {
    names = await io.readdir(dirname(pattern));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return names.filter((n) => matcher.test(n)).sort().map((n) => join(dirname(pattern), n));
}

/** The maxslewrate a configuration file sets, following include and confdir; null when none does. */
async function slewIn(path, io, depth = 0) {
  if (depth > 8) throw Object.assign(new Error(`${path}: includes nested deeper than 8`), { code: 'ENESTED' });
  let ppm = null;
  for (const { name, args } of directives(await io.readFile(path, 'utf8'))) {
    if (name === 'maxslewrate') {
      const value = Number(args[0]);
      if (!Number.isFinite(value)) throw Object.assign(new Error(`${path}: maxslewrate ${args[0]} is not a number`), { code: 'EVALUE' });
      ppm = value;
    } else if (name === 'include') {
      for (const file of await expand(args[0], io)) ppm = (await slewIn(file, io, depth + 1)) ?? ppm;
    } else if (name === 'confdir') {
      // Files ending .conf, by name across the folders; the first folder naming a file wins.
      const seen = new Map();
      for (const folder of args) {
        for (const file of await expand(join(folder, '*.conf'), io)) if (!seen.has(basename(file))) seen.set(basename(file), file);
      }
      for (const key of [...seen.keys()].sort()) ppm = (await slewIn(seen.get(key), io, depth + 1)) ?? ppm;
    }
  }
  return ppm;
}

/** The running chronyd: `{pid, config}`, config from its -f option or null; null when none runs. */
async function findChronyd(io) {
  let entries;
  try {
    entries = await io.readdir('/proc');
  } catch {
    return null;
  }
  for (const pid of entries.filter((e) => /^\d+$/.test(e))) {
    let comm;
    try {
      comm = (await io.readFile(`/proc/${pid}/comm`, 'utf8')).trim();
    } catch {
      continue;
    }
    if (comm !== 'chronyd') continue;
    let config = null;
    try {
      const argv = (await io.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
      const at = argv.indexOf('-f');
      if (at >= 0 && argv[at + 1]) config = argv[at + 1];
    } catch {
      // The packaged defaults are tried.
    }
    return { pid: Number(pid), config };
  }
  return null;
}

/**
 * The slew check: `null` when it passes or does not apply (not Linux, no
 * chronyd), else `{pid, config, ppm, set, error}`: `ppm` is the rate chronyd
 * runs with (`set` false when that is its default), or null with `error`
 * when its configuration cannot be read.
 */
export async function chronySlew({ platform = process.platform, io = fs } = {}) {
  if (platform !== 'linux') return null;
  const daemon = await findChronyd(io);
  if (!daemon) return null;
  const candidates = daemon.config ? [daemon.config] : DEFAULT_CONFIGS;
  for (const config of candidates) {
    try {
      const set = await slewIn(config, io);
      const ppm = set ?? CHRONY_DEFAULT_SLEW_PPM;
      return ppm <= MAX_SLEW_PPM ? null : { pid: daemon.pid, config, ppm, set: set !== null, error: null };
    } catch (error) {
      if (error.code === 'ENOENT' && !daemon.config && config !== candidates.at(-1)) continue;
      return { pid: daemon.pid, config, ppm: null, set: false, error: error.code ?? error.message };
    }
  }
  return null;
}

/** The refusal for a failed check, one line. */
export function slewRefusal(found) {
  const where = found.config;
  if (found.ppm === null) {
    return `chronyd (process ${found.pid}) runs and ${where} cannot be read (${found.error}): its slew rate is unknown, and the delay guard allows for 500 ppm. 'maxslewrate 500' in a readable configuration sets the bound.`;
  }
  const rate = found.set ? `maxslewrate ${found.ppm}` : `maxslewrate ${CHRONY_DEFAULT_SLEW_PPM}, its default`;
  return `chronyd (process ${found.pid}) slews the clocks at up to ${found.ppm} ppm (${rate}; ${where}); the delay guard allows for 500 ppm. 'maxslewrate 500' in ${where}, then a restart of chronyd, sets the bound.`;
}
