// The command line. No option takes a secret: the code lives in the keep
// file, never in the arguments or the environment.

import { isHost } from './code.js';
import { isIPv4 } from './listen.js';
import { DEFAULT_PORT, LAMPS } from './tsl.js';

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.code = 'EUSAGE';
  }
}

export const USAGE = `Usage: thast-tally-share [options]

Shares tally from a TSL UMD 5.0 sender through the Thåst Tally relay.
Viewers open the join link on iPhone or iPad with Thåst Tally installed.

Source
  --port N            UDP and TCP port for TSL UMD 5.0 (default ${DEFAULT_PORT})
  --bind ADDRESS      listen on this IPv4 address only (default: every address)
  --from ADDRESS,...  take packets from these senders only
  --lamp any|left|text|right
                      TSL 5.0 tally field read: LH, text, RH,
                      or any of the three (default any)
  --swap              TSL green lights RED, TSL red lights GREEN
  --no-names          share no camera names

Relay and code
  --relay HOST        relay host (default tally.thast.live)
  --keep FILE         keep the code in FILE (default: a file in the
                      user's state directory)
  --ephemeral         keep the code in memory only: a new code every start
  --log               log form: one line per change; the code is never shown
  --show              show the kept code's join link and QR code, then exit
  --new-code          replace the kept code, then exit; the old code is
                      revoked when the sharer next reaches the relay
  --resume            share again after the code was taken over or refused

  --version, --help

Exit status: 0 stopped; 1 internal error; 2 usage, keep file or chronyd's
slew rate; 3 source port; 4 code revoked or refused; 5 share taken over;
6 keep file in use by a running sharer; 7 relay closed the share for
malformed messages.
`;

const FLAGS = new Set(['--swap', '--no-names', '--ephemeral', '--log', '--show', '--new-code', '--resume', '--version', '--help']);
const VALUED = new Set(['--port', '--bind', '--from', '--lamp', '--relay', '--keep']);

export function parseArgs(argv) {
  const o = {
    port: DEFAULT_PORT, bind: null, from: null, lamp: 'any', swap: false, names: true, relay: null, keep: null,
    ephemeral: false, log: false, show: false, newCode: false, resume: false, version: false, help: false,
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    let name = argv[i];
    let value;
    const eq = name.indexOf('=');
    if (name.startsWith('--') && eq > 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (!FLAGS.has(name) && !VALUED.has(name)) throw new UsageError(`${name}: unknown option`);
    if (seen.has(name)) throw new UsageError(`${name}: given twice`);
    seen.add(name);
    if (FLAGS.has(name)) {
      if (value !== undefined) throw new UsageError(`${name}: takes no value`);
      if (name === '--no-names') o.names = false;
      else o[name.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = true;
      continue;
    }
    if (value === undefined) {
      if (i + 1 >= argv.length) throw new UsageError(`${name}: value missing`);
      value = argv[(i += 1)];
    }
    switch (name) {
      case '--port':
        if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new UsageError(`--port ${value}: not a port`);
        o.port = Number(value);
        break;
      case '--bind':
        if (!isIPv4(value)) throw new UsageError(`--bind ${value}: not an IPv4 address`);
        o.bind = value;
        break;
      case '--from': {
        const list = value.split(',').map((s) => s.trim()).filter(Boolean);
        const bad = list.find((a) => !isIPv4(a));
        if (!list.length || bad !== undefined) throw new UsageError(`--from ${bad ?? value}: not an IPv4 address`);
        o.from = new Set(list);
        break;
      }
      case '--lamp':
        if (!LAMPS.includes(value)) throw new UsageError(`--lamp ${value}: one of ${LAMPS.join(', ')}`);
        o.lamp = value;
        break;
      case '--relay': {
        const host = value.trim().toLowerCase();
        if (!isHost(host)) throw new UsageError(`--relay ${value}: not a host name`);
        o.relay = host;
        break;
      }
      case '--keep':
        if (!value) throw new UsageError('--keep: file name missing');
        o.keep = value;
        break;
      default:
        break;
    }
  }
  const modes = ['show', 'newCode', 'version', 'help'].filter((m) => o[m]);
  if (modes.length > 1) throw new UsageError('--show, --new-code, --version and --help exclude each other');
  if (o.ephemeral && (o.keep || o.show || o.newCode || o.resume)) throw new UsageError('--ephemeral keeps no file; it excludes --keep, --show, --new-code and --resume');
  return o;
}
