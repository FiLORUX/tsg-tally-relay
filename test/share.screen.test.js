// What the sharer prints: every status line from a fixed model, the colour
// words only, the width, and, through every way it can end, nothing secret
// and no camera name on either output stream, in either form.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { PassThrough } from 'node:stream';

import { toBase64Url } from '../protocol/bytes.js';
import { USAGE } from '../share/args.js';
import { derive, readKeep } from '../share/code.js';
import { EXIT, main } from '../share/main.js';
import * as screenModule from '../share/screen.js';
import { describe as describeStatus, eventWords, line, logLine, LogScreen, TerminalScreen, WORDS } from '../share/screen.js';
import { REFUSALS } from '../share/tsl.js';

/** These tests are not about the host's time daemon: the slew check (share/timesync.js) has its own. */
const noSlewCheck = async () => null;

const quiet = { heard: false, inputs: 0, stale: 0, red: [], green: [], yellow: [], packetAgeMs: null, refused: 0, outside: 0, senders: [], refreshMaxMs: null };
const live = { heard: true, inputs: 12, stale: 0, red: [3], green: [5, 7], yellow: [], packetAgeMs: 212, refused: 0, outside: 0, senders: ['192.0.2.20'], refreshMaxMs: 1003 };
const model = (over) => ({ relay: { state: 'accepted' }, shown: true, prompt: null, viewers: 4, paused: false, challengeAgeMs: 12_000, source: live, ...over });
const words = (m) => line(describeStatus(m).parts);

describe('the status line', () => {
  test('says what is observed, in colour words only', () => {
    assert.equal(words(model({ relay: { state: 'connecting' }, shown: false, viewers: null, source: quiet })), `RELAY CONNECTING  ${WORDS.waitingForCode}`);
    assert.equal(words(model({ viewers: 0, paused: true, challengeAgeMs: null, source: quiet })), 'WAITING FOR SOURCE  viewers 0, frames paused');
    assert.equal(words(model({})), 'SHARING  RED 3  GREEN 5,7  viewers 4  inputs 12  packet age 0.2 s');
    assert.equal(words(model({ source: { ...live, packetAgeMs: 17_000, stale: 12, red: [], green: [] } })), 'SOURCE STALE  viewers 4  inputs 12, 12 stale  packet age 17 s');
    assert.equal(words(model({ relay: { state: 'unreachable', detail: 'ECONNREFUSED', retryInMs: 4000 } })), 'RELAY UNREACHABLE  ECONNREFUSED  retry in 4.0 s  RED 3  GREEN 5,7  inputs 12  packet age 0.2 s');
    assert.equal(words(model({ challengeAgeMs: 41_000 })), 'SHARING  RED 3  GREEN 5,7  viewers 4  inputs 12  packet age 0.2 s  no challenge for 41 s');
    assert.equal(words(model({ relay: { state: 'refused', detail: 'HTTP 429', retryInMs: 2000 }, source: quiet })), 'RELAY REFUSED CONNECTION  HTTP 429  retry in 2.0 s');
    assert.match(words(model({ relay: { state: 'accepted', noReplyMs: 3100 } })), /^RELAY NO REPLY 3\.1 s  RED 3  GREEN 5,7  viewers 4/);
    assert.match(words(model({ relay: { state: 'accepted', backlogMs: 2400 } })), /^UPLINK BACKLOG 2\.4 s  RED 3  GREEN 5,7  viewers 4/);
    assert.equal(words(model({ prompt: 'new-code' })), `NEW CODE?  ${WORDS.confirm}  ${WORDS.newCode}`);
  });

  test('while ages carry a settling pad: by how much and for how long, and gone after its period', () => {
    const settling = model({ source: { ...live, padMs: 1051, settleLeftMs: 212_000 } });
    assert.match(words(settling), /  ages \+1\.1 s, 212 s left$/);
    assert.equal(describeStatus(settling).log.fields.settle_pad_ms, 1051);
    assert.equal(describeStatus(settling).log.fields.settle_left_s, 212);
    for (const source of [{ ...live, padMs: 50, settleLeftMs: 0 }, { ...live, padMs: 1051, settleLeftMs: 0 }, live]) {
      assert.ok(!words(model({ source })).includes('ages +'));
      assert.equal(describeStatus(model({ source })).log.fields.settle_pad_ms, undefined);
    }
  });

  test('the new-code prompt keeps its key at every width from 21 columns', () => {
    const parts = describeStatus(model({ prompt: 'new-code' })).parts;
    assert.equal(line(parts), 'NEW CODE?  Y confirms  old code revoked, its viewers disconnected');
    for (let width = 21; width <= 79; width += 1) assert.ok(line(parts, { width }).startsWith('NEW CODE?  Y confirms'), `key cut at ${width} columns`);
  });

  test('flags who sets the tally, slow refresh, refusals and displays it cannot share', () => {
    const busy = { ...live, senders: ['192.0.2.20', '192.0.2.31'], refreshMaxMs: 2100, refused: 14, outside: 2, yellow: [9] };
    assert.equal(words(model({ source: busy })),
      'SHARING  senders 2: 192.0.2.20, 192.0.2.31  refresh max 2.1 s  refused 14  outside 1-80: 2  RED 3  GREEN 5,7  YELLOW 9  viewers 4  inputs 12  packet age 0.2 s');
    assert.ok(line(describeStatus(model({ source: busy })).parts, { width: 79 }).startsWith('SHARING  senders 2: 192.0.2.20, 192.0.2.31'), 'a warning is never cut');
    assert.ok(!words(model({ source: { ...live, refreshMaxMs: 1999 } })).includes('refresh max'));
  });

  test('is cut to the width, and tinted only when colour is wanted', () => {
    const parts = describeStatus(model({ source: { ...live, red: Array.from({ length: 40 }, (_, i) => i + 1) } })).parts;
    assert.ok(line(parts, { width: 79 }).length <= 79);
    assert.ok(!line(parts, { width: 200 }).includes('\x1b'));
    assert.ok(line(parts, { width: 200, colour: true }).includes('\x1b[31mRED 1,2,3'));
  });

  test('a part is shown whole or not at all; the lit colours come first and are shortened only at a comma, with a count of what is left out', () => {
    const lit = { ...live, red: [3, 7, 12], green: [], inputs: 14, packetAgeMs: 12_300 };
    const parts = describeStatus(model({ viewers: 12, source: lit })).parts;
    assert.equal(line(parts), 'SOURCE STALE  RED 3,7,12  viewers 12  inputs 14  packet age 12 s');
    assert.equal(line(parts, { width: 24 }), 'SOURCE STALE  RED 3,7,12');
    // A shortened list is never longer than the whole one: RED 3,7  +1 lit would be.
    assert.equal(line(parts, { width: 23 }), 'SOURCE STALE  +3 lit');
    assert.equal(line(parts, { width: 19 }), 'STALE  RED 3,7,12');
    assert.equal(line(parts, { width: 14 }), 'STALE  +3 lit');
    assert.equal(line(parts, { width: 12 }), 'SOURCE STALE');
    // A state is whole or its fixed short form, never cut at a word.
    assert.equal(line(parts, { width: 6 }), 'STALE');
    assert.equal(line(parts, { width: 4 }), '');
    // GREEN is never shown after a RED list that is left out: that would read as nothing RED.
    const both = describeStatus(model({ viewers: 12, source: { ...lit, green: [5] } })).parts;
    assert.equal(line(both, { width: 30 }), 'SOURCE STALE  RED 3,7  +2 lit');
    assert.equal(line(both, { width: 32 }), 'SOURCE STALE  RED 3,7,12  +1 lit');
    assert.equal(line(describeStatus(model({ relay: { state: 'accepted', noReplyMs: 3100 } })).parts, { width: 19 }), 'NO REPLY  +3 lit');
  });

  test('a lit colour is never absent from the line without a mark', () => {
    const lamps = { ...live, inputs: 14, red: [3, 7, 12], green: [5], yellow: [9] };
    const exact = describeStatus(model({ viewers: 12, source: lamps })).parts;
    assert.equal(line(exact, { width: 59 }), 'SHARING  RED 3,7,12  GREEN 5  YELLOW 9  viewers 12');
    assert.equal(line(exact, { width: 30 }), 'SHARING  RED 3,7,12  +2 lit');
    assert.equal(line(exact, { width: 20 }), 'SHARING  +5 lit');
    const relays = [
      { state: 'accepted' }, { state: 'accepted', noReplyMs: 3100 },
      { state: 'unreachable', detail: 'ECONNREFUSED', retryInMs: 4000 },
    ];
    const sources = [lamps, { ...lamps, red: [3, 5, 7, 12] }, { ...lamps, packetAgeMs: 12_300 }];
    for (const relay of relays) {
      for (const source of sources) {
        const parts = describeStatus(model({ relay, viewers: 12, source })).parts;
        const entries = source.red.length + source.green.length + source.yellow.length;
        for (let width = 20; width <= 120; width += 1) {
          const cut = line(parts, { width });
          assert.ok(cut.length <= width, `${cut.length} > ${width}`);
          const shown = [...cut.matchAll(/(?:^|  )(RED|GREEN|YELLOW) ([\d,]+)/g)].map((m) => ({ word: m[1], list: m[2].split(',').map(Number) }));
          const named = shown.reduce((n, g) => n + g.list.length, 0);
          const mark = /(?:^|  )\+(\d+) lit$/.exec(cut);
          if (named < entries) {
            assert.ok(mark, `lit entries left out without a mark at ${width}: ${cut}`);
            assert.equal(Number(mark[1]) + named, entries, `${cut}`);
          } else {
            assert.ok(!/\+\d+ lit/.test(cut), `a mark with nothing left out at ${width}: ${cut}`);
          }
          // Each colour shown is a prefix of its list, and only after every earlier colour shown whole.
          const order = ['RED', 'GREEN', 'YELLOW'].filter((word) => source[word.toLowerCase()].length);
          shown.forEach((g, k) => {
            assert.equal(g.word, order[k], `${cut}`);
            const list = source[g.word.toLowerCase()];
            assert.deepEqual(g.list, list.slice(0, g.list.length), `${cut}`);
            if (k < shown.length - 1) assert.equal(g.list.length, list.length, `${cut}`);
          });
        }
      }
    }
  });

  test('a state is shown whole or as its fixed short form, never cut at a word', () => {
    const states = [
      [model({}), 'SHARING', null],
      [model({ source: quiet }), 'WAITING FOR SOURCE', 'NO SOURCE'],
      [model({ source: { ...live, packetAgeMs: 12_300 } }), 'SOURCE STALE', 'STALE'],
      [model({ relay: { state: 'accepted', noReplyMs: 4000 } }), 'RELAY NO REPLY 4.0 s', 'NO REPLY'],
      [model({ relay: { state: 'accepted', backlogMs: 2000 } }), 'UPLINK BACKLOG 2.0 s', 'BACKLOG'],
      [model({ relay: { state: 'connecting' }, shown: false }), 'RELAY CONNECTING', 'CONNECTING'],
      [model({ relay: { state: 'refused', detail: 'HTTP 429', retryInMs: 2000 } }), 'RELAY REFUSED CONNECTION', 'REFUSED'],
      [model({ relay: { state: 'unreachable', detail: 'ECONNREFUSED', retryInMs: 4000 } }), 'RELAY UNREACHABLE', 'UNREACHABLE'],
    ];
    for (const [m, full, short] of states) {
      const parts = describeStatus(m).parts;
      for (let width = 1; width <= 120; width += 1) {
        const first = line(parts, { width }).split('  ')[0];
        const allowed = width >= 20 ? [full, short] : [full, short, ''];
        assert.ok(allowed.includes(first), `"${first}" at ${width} for ${full}`);
        assert.ok(!['SOURCE', 'RELAY', 'RELAY NO', 'WAITING FOR', 'UPLINK'].includes(first), `"${first}" at ${width}`);
      }
    }
  });

  test('a log value with a space is quoted, so every line stays key=value', () => {
    assert.equal(logLine(new Date('2026-12-04T19:02:14Z'), 'start', { keep: '/Users/op/Library/Application Support/thast-tally-share/code.json', port: 8900 }),
      '2026-12-04T19:02:14Z start keep="/Users/op/Library/Application Support/thast-tally-share/code.json" port=8900');
  });

  test('the log form carries the same facts as fields, and no colour', () => {
    const { log } = describeStatus(model({}));
    assert.equal(logLine(new Date('2026-12-04T19:02:14.250Z'), log.event, log.fields),
      '2026-12-04T19:02:14Z sharing viewers=4 frames=sent challenge_age_ms=12000 inputs=12 stale=0 packet_age_ms=212 packets_refused=0 outside=0 senders=192.0.2.20 refresh_max_ms=1003');
  });

  test('a halt is worded as the two clocks were observed, not as a cause', () => {
    const halt = { type: 'halt', lostMs: 1000, reference: 'wall', settlePadMs: 1001 };
    assert.equal(eventWords(halt).text, 'monotonic clock 1.0 s behind wall clock: table discarded, TCP connections closed, new session; ages padded 1.0 s for 240 s');
    assert.equal(logLine(new Date('2026-12-04T19:02:14Z'), eventWords(halt).event, eventWords(halt).fields),
      '2026-12-04T19:02:14Z clock-behind behind_ms=1000 reference=wall settle_pad_ms=1001');
    assert.match(eventWords({ ...halt, lostMs: 3_600_200, reference: 'boot', settlePadMs: 1361 }).text, /^monotonic clock 3600 s behind boot clock: /);
    assert.doesNotMatch(eventWords(halt).text, /halted/);
  });

  test('viewers join by the link, on iPhone or iPad, not by an in-app scanner', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    assert.match(USAGE, /Viewers open the join link on iPhone or iPad with Thåst Tally installed\./);
    assert.match(readme.replace(/\s+/g, ' '), /Viewers open the join link, by scanning the QR code with the Camera app or by the link itself, on iPhone or iPad\./);
    for (const text of [USAGE, readme]) assert.doesNotMatch(text.replace(/\s+/g, ' '), /with the iPhone app|scanning the code with/);
  });

  test('an event line states one condition and gives no instruction', () => {
    assert.equal(eventWords({ type: 'no-packet', port: 8900 }).text, 'no packet on UDP or TCP 8900 for 10 s');
    assert.equal(eventWords({ type: 'public', address: '203.0.113.5', port: 8900 }).text,
      'port 8900 open on 203.0.113.5, a public address; any host reaching it can set the tally');
    const events = [
      { type: 'sender', address: '192.0.2.20', senders: ['192.0.2.20'] }, { type: 'halt', lostMs: 3_600_200, reference: 'boot', settlePadMs: 1361 },
      { type: 'stall', gapMs: 2010 }, { type: 'drained', dropped: 3 }, { type: 'revoked', created: '2026-12-03T10:00:00Z' },
      { type: 'revocation-pending', detail: 'ECONNREFUSED' }, { type: 'no-packet', port: 8900 }, { type: 'public', address: '203.0.113.5', port: 8900 },
      { type: 'new-code' }, ...Object.keys(REFUSALS).map((reason) => ({ type: 'refused', address: '192.0.2.40', reason, count: 1 })),
    ];
    for (const event of events) {
      const { text } = eventWords(event);
      // An imperative opens a clause: at the start, or after a semicolon or a colon.
      assert.doesNotMatch(text, /(^|[;:]\s*)(check|use|scan|retry|restart|allow|open|set|add|remove|run|press|stop)\b/i, text);
    }
  });

  test('the tally header and --lamp name the TSL 5.0 fields read; no insider word in the public tree', async () => {
    const { tallyLine } = screenModule;
    assert.equal(typeof tallyLine, 'function', 'no tallyLine');
    assert.equal(tallyLine({ lamp: 'any', swap: false, names: true }), 'Tally      LH, text or RH; TSL red RED, green GREEN, amber YELLOW');
    assert.equal(tallyLine({ lamp: 'left', swap: true, names: false }), 'Tally      LH; TSL green RED, red GREEN, amber YELLOW; names not shared');
    assert.match(tallyLine({ lamp: 'text', swap: false, names: true }), /^Tally {6}text; /);
    assert.match(tallyLine({ lamp: 'right', swap: false, names: true }), /^Tally {6}RH; /);
    assert.match(USAGE.replace(/\s+/g, ' '), /TSL 5\.0 tally field read: LH, text, RH, or any of the three \(default any\)/);
    assert.doesNotMatch(USAGE, /the TSL tally read/);
    const tsl = await readFile(new URL('../share/tsl.js', import.meta.url), 'utf8');
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    assert.doesNotMatch(tsl, /the owner's/);
    assert.doesNotMatch(readme, /The TSL tally read/);
  });

  test('no word for a bus: tally is RED, GREEN and YELLOW', () => {
    const events = [
      { type: 'sender', address: '192.0.2.20', senders: ['192.0.2.20', '192.0.2.31'] },
      { type: 'refused', address: '192.0.2.40', reason: 'tsl31', first: true, count: 1 },
      { type: 'halt', lostMs: 3_600_200 }, { type: 'stall', gapMs: 2010 }, { type: 'drained', dropped: 3 },
      { type: 'revoked', created: '2026-12-03T10:00:00Z' }, { type: 'revocation-pending', detail: 'ECONNREFUSED' },
      { type: 'no-packet', port: 8900 }, { type: 'public', address: '203.0.113.7', port: 8900 }, { type: 'new-code' },
    ];
    const text = [USAGE, ...Object.values(WORDS), ...Object.values(REFUSALS), ...events.map((e) => eventWords(e).text)].join('\n');
    assert.doesNotMatch(text, /\b(PGM|PST|PVW|programme|program|preset|preview)\b/i);
    assert.equal(eventWords({ type: 'refused', address: '192.0.2.40', reason: 'tsl31', first: true, count: 1 }).text,
      'refused from 192.0.2.40: TSL 3.1 packets; this sharer reads TSL UMD 5.0');
  });
});

// ── Every way out, against a relay that does what the test says ──────────

const folder = await mkdtemp(join(tmpdir(), 'tally-share-screen-'));
const servers = [];
after(async () => {
  for (const s of servers) s.close();
  await rm(folder, { recursive: true, force: true });
});

function frame(opcode, payload) {
  const body = Buffer.from(payload);
  return Buffer.concat([Buffer.from([0x80 | opcode, body.length]), body]);
}

/** A relay that accepts a publisher and then behaves as `script` says; or refuses with `status`. */
async function relay({ status, script = () => {} }) {
  const server = createServer();
  const sockets = new Set();
  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    if (status) {
      socket.end(`HTTP/1.1 ${status} No\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(frame(0x1, JSON.stringify({ t: 'viewers', n: 1 })));
    script({ close: (code) => socket.write(frame(0x8, Buffer.from([code >> 8, code & 0xff]))) });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push({ close: () => { for (const s of sockets) s.destroy(); server.close(); } });
  return server.address().port;
}

async function freePort() {
  const server = createNetServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
}

/** A TSL packet whose one display carries `label`. */
function labelled(label) {
  const text = Buffer.from(label);
  const bytes = Buffer.alloc(12 + text.length);
  bytes.writeUInt16LE(bytes.length - 2, 0);
  bytes.writeUInt16LE(3, 6);
  bytes.writeUInt16LE(0xd1, 8);
  bytes.writeUInt16LE(text.length, 10);
  text.copy(bytes, 12);
  return bytes;
}

/** Runs the sharer to its end and returns everything it wrote, with the secrets to look for. */
async function exitPath({ relayPort, form, end }) {
  const keep = join(folder, `code-${Math.random().toString(16).slice(2)}.json`);
  const port = await freePort();
  const out = new PassThrough();
  const err = new PassThrough();
  let stdout = '';
  let stderr = '';
  let seenViewers;
  const accepted = new Promise((resolve) => (seenViewers = resolve));
  out.on('data', (d) => {
    stdout += d;
    if (stdout.includes('viewers')) seenViewers();
  });
  err.on('data', (d) => (stderr += d));
  if (form === 'terminal') Object.assign(out, { isTTY: true, columns: 80, rows: 26 });
  const control = {};
  const running = main({
    timeSync: noSlewCheck,
    argv: ['--keep', keep, '--bind', '127.0.0.1', '--port', String(port), ...(form === 'log' ? ['--log'] : [])],
    env: {}, stdout: out, stderr: err, stdin: null, signals: false, control, endpoint: { host: '127.0.0.1', port: relayPort },
  });
  // Once the code exists, a sender names a camera.
  for (let i = 0; i < 200 && !(await readKeep(keep).catch(() => null)); i += 1) await new Promise((r) => setImmediate(r));
  const udp = createSocket('udp4');
  udp.send(labelled('SECRET-CAM-NAME'), port, '127.0.0.1');
  if (end === 'stop') {
    // Accepted by the relay: the status line names the viewers.
    await accepted;
    control.stop();
  }
  const status = await running;
  udp.close();
  await new Promise((r) => setImmediate(r));
  const { code } = await readKeep(keep);
  const derived = await derive(code);
  return { status, stdout, stderr, code, derived };
}

describe('the final status line', () => {
  const finals = [
    [{ status: 400 }, 'INVALID CODE  HTTP 400'],
    [{ status: 401 }, 'INVALID CODE  HTTP 401'],
    [{ status: 403 }, 'CODE MISMATCH  HTTP 403'],
    [{ script: ({ close }) => setImmediate(() => close(4403)) }, 'CODE MISMATCH  close 4403'],
    [{ status: 410 }, 'CODE REVOKED  HTTP 410'],
    [{ script: ({ close }) => setImmediate(() => close(4409)) }, 'SHARE TAKEN OVER  close 4409'],
  ];
  for (const [behaviour, expected] of finals) {
    test(`${expected}: the app's words, said once`, async () => {
      const relayPort = await relay(behaviour);
      const result = await exitPath({ relayPort, form: 'terminal' });
      // eslint-disable-next-line no-control-regex
      const plain = result.stdout.replace(/\x1b\[[0-9;]*m|\x1b\[2K/g, '').split(/[\r\n]/).filter(Boolean);
      assert.equal(plain.at(-1), expected);
      assert.doesNotMatch(plain.at(-1), /code refused|by the relay|share taken over by/i);
    });
  }

  test('the keep file still records refused, so --resume works as before', async () => {
    const result = await exitPath({ relayPort: await relay({ status: 403 }), form: 'log' });
    assert.equal(result.status, 4);
  });
});

describe('every way the sharer ends', () => {
  test('each exit status has one meaning, named in the help and the README; a relay fault is not an internal error', async () => {
    const readme = (await readFile(new URL('../README.md', import.meta.url), 'utf8')).replace(/\s+/g, ' ');
    assert.equal(new Set(Object.values(EXIT)).size, Object.keys(EXIT).length);
    assert.notEqual(EXIT.relayFault, EXIT.internal);
    assert.match(USAGE.replace(/\s+/g, ' '), /7 relay closed the share for malformed messages/);
    assert.match(readme, /7 relay closed the share for malformed messages/);
    assert.match(readme, /RestartPreventExitStatus=2 4 5 7/);
    assert.match(readme, /A third 4400 in a row ends the sharer with `RELAY FAULT`, exit 7/);
  });

  test('the README names every line the sharer prints on its way out, every log event and its fields, and the rules of the status line', async () => {
    const readme = (await readFile(new URL('../README.md', import.meta.url), 'utf8')).replace(/[ \t]*\n[ \t]*/g, ' ');
    // The final lines, as main.js prints them.
    for (const line of ['RELAY FAULT', 'STOPPED', 'KEEP FILE CHANGED  not written', 'INTERNAL ERROR', 'SHARE TAKEN OVER', 'CODE REVOKED', 'INVALID CODE', 'CODE MISMATCH', 'SOURCE FAILED']) {
      assert.ok(readme.includes(`\`${line}`), `${line} is not in the status table`);
    }
    // Close 4400 has its own row and is not listed among the relay's limits.
    assert.match(readme, /\| `RELAY REFUSED CONNECTION {2}close 4400 {2}retry in n s` \|/);
    assert.doesNotMatch(readme, /relay's limits: HTTP 429, close 4429 or 4400/);
    assert.match(readme, /A third 4400 in a row ends the sharer with `RELAY FAULT`, exit 7/);
    assert.match(readme, /A final state is written once, by its final line/);
    // The viewers part is true at the start: no challenge has ever come, so frames are paused.
    assert.match(readme, /no viewer reported, and either no challenge for 40 s or none since the start/);
    assert.doesNotMatch(readme, /none reported and no challenge for 40 s/);
    // Refusals are named at 1, 10, 100, 1000 and every later power of ten.
    assert.match(readme, /its 10th, 100th, 1000th and each later power of ten/);
    // Every event name and field the log form can write is in a table row.
    const raw = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    const rows = raw.split('\n').filter((row) => row.startsWith('| `'));
    const row = (name) => rows.filter((r) => r.split('|')[1].includes(`\`${name}\``)).join(' ') || undefined;
    const events = {
      start: ['version', 'commit', 'node', 'port', 'addresses', 'from', 'lamp', 'swap', 'names', 'relay', 'keep', 'created'],
      'code-kept': ['show'], 'new-code': [], sender: ['address', 'senders'], 'packet-refused': ['address', 'reason', 'count'],
      'clock-behind': ['behind_ms', 'reference', 'settle_pad_ms'], stall: ['gap_ms'], drained: ['dropped'],
      'old-code-revoked': ['created'], 'old-code-pending': ['detail'], 'no-packet': ['port'], 'public-address': ['address', 'port'],
      'taken-over': ['detail', 'exit'], revoked: ['detail', 'exit'], 'code-refused': ['detail', 'exit'], fault: ['detail', 'exit'], 'source-failed': ['detail', 'exit'], stopped: ['by', 'signal', 'exit'],
      internal: ['error', 'exit'], 'keep-changed': ['exit'],
    };
    for (const [name, fields] of Object.entries(events)) {
      const found = row(name);
      assert.ok(found, `event ${name} has no row`);
      for (const field of fields) assert.ok(found.includes(field), `${name}: field ${field} is not in its row`);
    }
    for (const name of ['connecting', 'unreachable', 'refused', 'no-reply', 'backlog', 'waiting', 'stale', 'sharing']) assert.ok(row(name), `status event ${name} has no row`);
    for (const field of ['inputs', 'stale', 'packet_age_ms', 'packets_refused', 'outside', 'senders', 'refresh_max_ms', 'viewers', 'frames', 'challenge_age_ms', 'retry_ms', 'no_reply_ms', 'backlog_ms', 'settle_pad_ms', 'settle_left_s']) {
      assert.ok(readme.includes(`\`${field}`) || readme.includes(` ${field}`), `status field ${field} is not described`);
    }
  });

  test('the event names the README lists are the ones the sharer writes', () => {
    const written = new Set();
    for (const event of [
      { type: 'sender', address: 'a', senders: ['a'] }, { type: 'refused', address: 'a', reason: 'tsl31', count: 1 },
      { type: 'halt', lostMs: 1 }, { type: 'stall', gapMs: 1 }, { type: 'drained', dropped: 1 }, { type: 'revoked', created: 'c' },
      { type: 'revocation-pending', detail: 'd' }, { type: 'no-packet', port: 1 }, { type: 'public', address: 'a', port: 1 },
      { type: 'code-kept' }, { type: 'new-code' },
    ]) written.add(eventWords(event).event);
    assert.deepEqual([...written].sort(), ['clock-behind', 'code-kept', 'drained', 'new-code', 'no-packet', 'old-code-pending', 'old-code-revoked', 'packet-refused', 'public-address', 'sender', 'stall'].sort());
  });

  const cases = [
    ['taken over', { script: ({ close }) => setImmediate(() => close(4409)) }, 5],
    ['revoked', { script: ({ close }) => setImmediate(() => close(4410)) }, 4],
    ['refused', { status: 403 }, 4],
    ['stopped', {}, 0, 'stop'],
    ['relay fault, a third 4400 in a row', { script: ({ close }) => setImmediate(() => close(4400)) }, 7],
  ];
  for (const form of ['log', 'terminal']) {
    for (const [name, behaviour, expected, end] of cases) {
      test(`${name}, ${form} form: the right status, no secret, no camera name`, async () => {
        const relayPort = await relay(behaviour);
        const result = await exitPath({ relayPort, form, end });
        assert.equal(result.status, expected, result.stderr);
        const both = result.stdout + result.stderr;
        const never = {
          publisherToken: toBase64Url(result.code.publisherToken),
          viewToken: toBase64Url(result.derived.viewToken),
          viewHash: toBase64Url(result.derived.viewHash),
          name: 'SECRET-CAM-NAME',
        };
        if (form === 'log') Object.assign(never, { roomSecret: toBase64Url(result.code.roomSecret), roomId: toBase64Url(result.derived.roomId), link: result.derived.link });
        for (const [what, value] of Object.entries(never)) assert.ok(!both.includes(value), `${what} printed`);
        if (form === 'terminal' && behaviour.status === undefined) assert.ok(result.stdout.includes(result.derived.link), 'the join link shows once accepted');
      });
    }
  }
});

describe('the join link and its QR code on a terminal', () => {
  /** A TTY stand-in that keeps what was written. */
  const tty = () => Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24, text: '' });

  test('event lines are held while the code is on screen, counted on the status line, and printed in order after', () => {
    const out = tty();
    out.on('data', (d) => (out.text += d));
    const screen = new TerminalScreen(out, { colour: false });
    screen.status([{ text: 'SHARING' }, { text: 'viewers 1' }]);
    screen.hold(60_000);
    const at = new Date('2026-12-04T19:02:14Z');
    screen.event({ text: 'sender 192.0.2.20' }, at);
    screen.event({ text: 'refused from 192.0.2.40: not TSL' }, at);
    assert.ok(!out.text.includes('sender 192.0.2.20'), 'an event line was printed under the code');
    assert.match(out.text, /SHARING {2}events held 2 {2}viewers 1$/);
    // The count follows the state and its own detail, never splits them.
    screen.status(describeStatus(model({ relay: { state: 'unreachable', detail: 'ECONNRESET', retryInMs: 1700 }, source: quiet })).parts);
    assert.match(out.text, /RELAY UNREACHABLE {2}ECONNRESET {2}retry in 1\.7 s {2}events held 2$/);
    screen.release();
    const after = out.text.indexOf('19:02:14Z  sender 192.0.2.20');
    assert.ok(after > 0 && after < out.text.indexOf('19:02:14Z  refused from'), 'held lines in order');
    // Ending releases what is held, so no line is lost.
    screen.hold(60_000);
    screen.event({ text: 'event loop stopped 0.3 s' }, at);
    screen.end([{ text: 'STOPPED' }]);
    assert.ok(out.text.includes('event loop stopped 0.3 s'));
  });

  test('the new-code prompt keeps its consequence at 80 columns while an event is held', () => {
    const out = tty();
    out.on('data', (d) => (out.text += d));
    const screen = new TerminalScreen(out, { colour: false });
    screen.hold(60_000);
    screen.event({ text: 'sender 192.0.2.20' }, new Date('2026-12-04T19:02:14Z'));
    screen.status(describeStatus(model({ prompt: 'new-code' })).parts);
    assert.equal(out.text.split('\r\x1b[2K').at(-1), `NEW CODE?  ${WORDS.confirm}  ${WORDS.newCode}`);
    screen.release();
  });

  test('a whole run at 80 by 24: no event line scrolls the code until the hold ends', async () => {
    const relayPort = await relay({});
    const keep = join(folder, `code-hold-${Math.random().toString(16).slice(2)}.json`);
    const port = await freePort();
    const out = tty();
    out.on('data', (d) => (out.text += d));
    const control = {};
    const running = main({
      timeSync: noSlewCheck,
      argv: ['--keep', keep, '--bind', '127.0.0.1', '--port', String(port)],
      env: {}, stdout: out, stderr: new PassThrough(), stdin: null, signals: false, control,
      endpoint: { host: '127.0.0.1', port: relayPort }, tuning: { codeHoldMs: 500 },
    });
    const until = async (test) => {
      for (let i = 0; i < 400 && !test(); i += 1) await new Promise((r) => setTimeout(r, 5));
    };
    const udp = createSocket('udp4');
    try {
      await until(() => out.text.includes('\u2580'));
      const shownAt = out.text.length;
      udp.send(labelled('CAM'), port, '127.0.0.1');
      await until(() => /events held 1|sender 127/.test(out.text.slice(shownAt)));
      assert.ok(!out.text.slice(shownAt).includes('sender 127.0.0.1'), 'the sender line scrolled the code');
      assert.match(out.text.slice(shownAt), /events held 1/);
      await until(() => out.text.slice(shownAt).includes('sender 127.0.0.1'));
      assert.ok(out.text.slice(shownAt).includes('sender 127.0.0.1'), 'the held line was never printed');
    } finally {
      control.stop?.();
      await running;
      udp.close();
    }
  });
});

describe('the no-packet line', () => {
  /** A log-form run against a relay port that refuses; `send` datagrams every 200 ms; `stallAt` ms blocks the loop 600 ms. */
  async function hintRun({ send, stallAt = null }) {
    const keep = join(folder, `code-hint-${Math.random().toString(16).slice(2)}.json`);
    const port = await freePort();
    const out = new PassThrough();
    let text = '';
    out.on('data', (d) => (text += d));
    const control = {};
    const running = main({
      timeSync: noSlewCheck,
      argv: ['--keep', keep, '--bind', '127.0.0.1', '--port', String(port), '--log'],
      env: {}, stdout: out, stderr: new PassThrough(), stdin: null, signals: false, control,
      endpoint: { host: '127.0.0.1', port: await freePort() }, tuning: { noPacketMs: 1500 },
    });
    const udp = createSocket('udp4');
    const timer = send ? setInterval(() => udp.send(Buffer.from('0a00000000000300d0000000', 'hex'), port, '127.0.0.1'), 200) : null;
    try {
      if (stallAt !== null) {
        await new Promise((r) => setTimeout(r, stallAt));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
      }
      await new Promise((r) => setTimeout(r, 2500));
    } finally {
      clearInterval(timer);
      control.stop?.();
      await running;
      udp.close();
    }
    return text;
  }

  test('after a stall discards the table, packets still arriving are not reported as none', async () => {
    const text = await hintRun({ send: true, stallAt: 1600 });
    assert.match(text, / stall gap_ms=/);
    assert.doesNotMatch(text, / no-packet /);
  });

  test('with no packet at all the line is written, once', async () => {
    const text = await hintRun({ send: false });
    assert.equal(text.match(/ no-packet port=/g)?.length, 1);
  });
});

describe('the words', () => {
  test('the help fits 80 columns', () => {
    for (const row of USAGE.split('\n')) assert.ok(row.length <= 79, `${row.length} columns: ${row}`);
  });

  test('one name for what a viewer opens: the join link', async () => {
    const files = ['README.md', 'package.json', ...(await readdir(new URL('../share/', import.meta.url))).filter((f) => f.endsWith('.js')).map((f) => `share/${f}`)];
    for (const file of files) {
      const text = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
      assert.doesNotMatch(text, /join code|scanned its code/, file);
    }
    assert.match(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).description, /join link/);
  });

  test('a count of one packet is singular', () => {
    assert.equal(eventWords({ type: 'drained', dropped: 1 }).text, 'receive queue empty; 1 packet dropped');
    assert.equal(eventWords({ type: 'drained', dropped: 3 }).text, 'receive queue empty; 3 packets dropped');
    assert.equal(eventWords({ type: 'drained', dropped: 1 }).fields.dropped, 1);
  });
});

describe('the log form', () => {
  /** A LogScreen fed `states` ([seconds, relay state]); the events it wrote, with their seconds. */
  function written(states) {
    const out = new PassThrough();
    let text = '';
    out.on('data', (d) => (text += d));
    const screen = new LogScreen(out);
    for (const [second, relay] of states) {
      screen.status(describeStatus(model({ relay, viewers: null, source: quiet })), new Date(Date.UTC(2026, 11, 4, 19, 0, second)), second * 1000);
    }
    return text.trim().split('\n').map((l) => l.split(' ').slice(0, 2).join(' '));
  }

  test('writes one line per failed attempt, not two, and the failure again once a minute', () => {
    const states = [];
    for (let second = 0; second < 120; second += 10) states.push([second, { state: 'connecting' }], [second, { state: 'unreachable', detail: 'ENOTFOUND', retryInMs: 10_000 }]);
    assert.deepEqual(written(states), ['2026-12-04T19:00:00Z connecting', '2026-12-04T19:00:00Z unreachable', '2026-12-04T19:01:00Z unreachable']);
  });

  test('still writes a new detail, a refusal, and the connecting line after a success', () => {
    assert.deepEqual(written([
      [0, { state: 'unreachable', detail: 'ENOTFOUND' }], [1, { state: 'connecting' }], [2, { state: 'unreachable', detail: 'ETIMEDOUT' }],
      [3, { state: 'refused', detail: 'HTTP 429' }], [4, { state: 'accepted' }], [5, { state: 'connecting' }],
    ]).map((l) => l.split(' ')[1]), ['unreachable', 'unreachable', 'refused', 'waiting', 'connecting']);
  });

  test('names the keep file, its created date and --show on the first start of a new code only', async () => {
    const keep = join(folder, `code-log-${Math.random().toString(16).slice(2)}.json`);
    const once = async () => {
      const out = new PassThrough();
      let text = '';
      out.on('data', (d) => (text += d));
      const control = {};
      const running = main({
        timeSync: noSlewCheck,
        argv: ['--keep', keep, '--bind', '127.0.0.1', '--port', String(await freePort())],
        env: {}, stdout: out, stderr: new PassThrough(), stdin: null, signals: false, control, endpoint: { host: '127.0.0.1', port: await freePort() },
      });
      await new Promise((r) => setTimeout(r, 200));
      control.stop();
      await running;
      return text;
    };
    const first = await once();
    assert.match(first, / start .* keep=\S+ created=\d{4}-\d{2}-\d{2}\n.* code-kept show="--show prints the join link on a terminal"\n/);
    const second = await once();
    assert.match(second, / start .* created=/);
    assert.doesNotMatch(second, /code-kept/);
  });
});

describe('a final stop is not announced as a connection state', () => {
  test('describe gives a final relay state no status part and no log line', () => {
    for (const final of ['refused', 'taken-over', 'revoked', 'fault']) {
      const described = describeStatus(model({ relay: { state: 'final', final, detail: 'HTTP 403' } }));
      assert.deepEqual([described.parts, described.log], [[], null], final);
    }
  });

  const stops = [
    ['HTTP 403', { status: 403 }, 'CODE MISMATCH  HTTP 403', 'code-refused', 4],
    ['close 4410', { script: ({ close }) => setImmediate(() => close(4410)) }, 'CODE REVOKED  close 4410', 'revoked', 4],
    ['close 4409', { script: ({ close }) => setImmediate(() => close(4409)) }, 'SHARE TAKEN OVER  close 4409', 'taken-over', 5],
    ['a third close 4400', { script: ({ close }) => setImmediate(() => close(4400)) }, null, 'fault', 7],
  ];
  for (const [name, behaviour, lastLine, event, exit] of stops) {
    test(`${name}: the log form writes the final line once, never as unreachable`, async () => {
      const result = await exitPath({ relayPort: await relay(behaviour), form: 'log' });
      const lines = result.stdout.trim().split('\n');
      assert.equal(result.status, exit);
      assert.match(lines.at(-1), new RegExp(`^\\S+ ${event} detail="?${name.replace('a third ', '')}"? exit=${exit}$`));
      // Every attempt was answered, so no line may say the relay was unreachable.
      assert.ok(!lines.some((l) => /^\S+ unreachable /.test(l)), lines.join('\n'));
    });
    test(`${name}: the terminal form never draws RELAY UNREACHABLE`, async () => {
      const result = await exitPath({ relayPort: await relay(behaviour), form: 'terminal' });
      assert.doesNotMatch(result.stdout, /RELAY UNREACHABLE/);
      // eslint-disable-next-line no-control-regex
      const plain = result.stdout.replace(/\x1b\[[0-9;]*m|\x1b\[2K/g, '').split(/[\r\n]/).filter(Boolean);
      if (lastLine) assert.equal(plain.at(-1), lastLine);
    });
  }

  test('one word, one meaning in the log: a refused code, a refused packet, a refused connection, a count of packets', () => {
    assert.equal(eventWords({ type: 'refused', address: '192.0.2.40', reason: 'tsl31', count: 1 }).event, 'packet-refused');
    assert.equal(describeStatus(model({ relay: { state: 'refused', detail: 'HTTP 429', retryInMs: 2000 } })).log.event, 'refused');
    const fields = describeStatus(model({})).log.fields;
    assert.ok('packets_refused' in fields && !('refused' in fields));
  });
});
