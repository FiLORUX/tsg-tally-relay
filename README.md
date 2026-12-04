# Thåst Tally relay

A Cloudflare Worker that passes tally from a sharing device to the devices
that open its join link. Frames are encrypted end to end; the relay holds no
key and stores no content.

Version 1 of the protocol is defined here by `protocol/` (the reference
implementation of both ends) and `fixtures/` (byte vectors and behaviour
timelines). Comments that name `docs/THAST-TALLY-RELAY-SPEC.md` refer to the
specification kept with the app's own source, which is not part of this
repository.

## The protocol in brief

- Two secrets of 32 random bytes are made on the sharing device. The publisher
  token owns the room (the room id is a hash of it); the room secret, carried
  only in the fragment of the join link, opens the frames and admits viewers.
- Frames are AES-256-GCM under a key derived (HKDF-SHA-256) per publishing
  session. The relay never holds a key.
- A viewer bounds the age of what it receives from the echo of a random
  challenge it sent, never from the time of receipt. Data not confirmed by the
  source within three seconds is shown as no link, and every failure ends in
  silence, which is the same.
- A relay operator who also holds a room secret could forge frames to its
  viewers: version 1 does not sign them. Serve the landing page only from a
  host you trust, since a link opened in a browser hands its fragment to that
  page's script.

## Quick start

```bash
npm test                 # protocol, delay guard, pages, sharer; no dependencies
npx wrangler dev         # the relay on this machine
npx wrangler deploy      # to your own Cloudflare account
```

The room tests and the sharer's end-to-end test run in a local Workers
runtime when an installed Wrangler is named; without the variable they are
reported as skipped:

```bash
TALLY_WRANGLER=/path/to/node_modules/wrangler/bin/wrangler.js npm test
```

In that local runtime a socket the relay closes from outside its own message
can take about ten seconds to finish closing; the close frame itself is sent
at once.

## Layout

| Path | Content |
|---|---|
| `worker/` | Routing, one Durable Object per room, rate limits, the association file and landing page |
| `protocol/` | Reference implementation of publisher and viewer; the app is written against it |
| `fixtures/` | Byte vectors and behaviour timelines for the Swift tests. Regenerate with `npm run fixtures`; a changed byte is a changed protocol |
| `share/` | The headless sharer: TSL UMD 5.0 to the relay from a computer (below) |
| `test/`, `tools/` | Tests and the fixture generator |

A browser arriving over plain http is redirected to https by the Worker
itself, for zones that do not do so.

## Settings

| Variable | Meaning |
|---|---|
| `MAX_VIEWERS` | Viewers one room admits (40) |
| `APP_IDS` | `TEAMID.bundle.id` list for universal links; empty serves no association file |
| `APP_STORE_URL`, `PRIVACY_URL` | Links on the landing page |
| `CONNECT_LIMIT` | Optional rate limiting binding per client address |

The Cloudflare allowances are per account: a public relay shares them with
every other Worker there, and a public relay can spend them.

## Headless sharer

**Status, 04/12/2026.** Automated tests, Node.js 26.13 on Linux: 235 of
235 pass with `TALLY_WRANGLER` set (222 without it). They include a
simulated sharer host against the reference publisher and viewer (clock
halts, event-loop stalls, slews, the settling pad), and, against the relay
in `wrangler dev` 4.168.0, a datagram lighting a lamp and NO LINK 3 s after
the source stops, a lost socket and a restart, a new code revoking the old
one, and a copy of the code taking the share over. Local end-to-end runs:
the sharer in its own process, the relay in `wrangler dev`, an independent
viewer with its own delay guard, TSL from software senders on 127.0.0.1,
and a check every 5 ms that no colour shows without a datagram confirming
it within 3 s. Cases: the source stopped (RED ended 2890 to 2942 ms after
the last datagram); event-loop stops of 60 ms to 6 s; truncated, malformed,
oversized, header-only and screen-control datagrams and displays outside 1
to 80; 80 displays; the uplink held for 4 and 8 s and reset for 6 s;
SIGTERM and SIGKILL restarts; two sharers on one code; wall-clock steps of
+5, -5 and -30 s; simulated suspends of 2, 5 and 20 s, one with the wall
clock stepped back; TCP source stalls, a suspend and a 10 s backlog; every
display index named, then a broadcast. No colour showed without such a
datagram, except after datagrams with control bit 15 set, which confirm
their tally bits under TSL 5.0 and which the check did not count. Not run:
a hardware TSL UMD source, a mobile network, Windows, macOS, a real
suspend, a phone scanning the terminal's QR code, a production.

`share/` publishes a TSL UMD 5.0 source through the relay, as Share in the
iPhone app does, from a computer that stays in place: a server, a Raspberry
Pi, a laptop. Viewers open the join link, by scanning the QR code with the
Camera app or by the link itself, on iPhone or iPad. Node.js 22 or later,
no dependency, no build. Observed on Linux; macOS and Windows not
verified.

```bash
git clone https://github.com/FiLORUX/tsg-tally-relay && cd tsg-tally-relay
node share/cli.js          # TSL on UDP and TCP port 8900, shared through tally.thast.live

npx github:FiLORUX/tsg-tally-relay#<commit>     # without a clone; needs git
```

The first run makes a code and keeps it; later runs share the same code until
it is replaced, as in the app. The join link and its QR code appear once the
relay has accepted the share. For unattended use run a pinned commit
(`git checkout <commit>`, or `#<commit>` with npx), not a moving branch: this
repository is published by force-push. Debian 12 and Ubuntu 24.04
ship Node.js 18, which the sharer refuses (`Node.js 22 or later required;
found 18.19.0.`); Node.js 22 or later comes from nodejs.org or NodeSource.

### Options

| Option | Meaning |
|---|---|
| `--port N` | UDP and TCP port for TSL UMD 5.0; default 8900 |
| `--bind ADDRESS` | Listen on this IPv4 address only; default every address |
| `--from ADDRESS,...` | Take packets from these senders only. UDP does not authenticate a sender address: this keeps out mistakes, not an attacker |
| `--lamp any\|left\|text\|right` | TSL 5.0 tally field read: `left` is LH, `text` is text, `right` is RH, `any` is any of the three; default any |
| `--swap` | TSL green lights RED, TSL red lights GREEN; amber is YELLOW either way |
| `--no-names` | Share no camera names |
| `--relay HOST` | Relay host; default `tally.thast.live`. A kept code is bound to its host |
| `--keep FILE` | Keep the code in FILE. Default: `$XDG_STATE_HOME/thast-tally-share/code.json` (else `~/.local/state/...`); on macOS `~/Library/Application Support/thast-tally-share/code.json` |
| `--ephemeral` | Code in memory only: a new code at every start |
| `--log` | Log form: one line per change, the code never shown. Also whenever output is not a terminal |
| `--show` | Print the kept code's join link and QR code to a terminal, then exit. Never the publisher token |
| `--new-code` | Replace the kept code, then exit; refused while a sharer uses the file. The old code is revoked when the sharer next reaches the relay |
| `--resume` | Share again after the code was taken over or refused |

Keys on a terminal: `N` new code, then `Y` (any other key, or 10 s, cancels);
`C` the code again; `Ctrl-C` stop. Exit status: 0 stopped; 1 internal error;
2 usage, keep file or chronyd's slew rate; 3 source port; 4 code revoked or refused; 5 share
taken over; 6 keep file in use by a running sharer; 7 relay closed the share
for malformed messages.

The keep file's lock, `FILE.lock`, records the process id, the boot
(`/proc/sys/kernel/random/boot_id`) and the process's start time. A lock
left by a power cut or a kill is taken over at the next start, even when
its process id now belongs to another process. A lock of the earlier form,
the process id alone, is taken over when the process now holding that id
started more than 2 s after the lock was written. The lock is written whole
and then linked into place, so two sharers started together never both hold
it. Without `/proc` (macOS, Windows) the process id alone decides.

### Status

The last line is redrawn; events are printed above it with their UTC time.
Its parts are in order of importance: the state and its detail, warnings,
the lit colours, viewers, inputs, packet age. Each is shown whole: on a
narrow terminal the line ends before the first part that does not fit. The
lit colours are one group, shortened at a comma in the order RED, GREEN,
YELLOW; when any is left out the group ends with `+n lit`, the count of lamp
entries not shown (`RED 3,7  +2 lit`), and a part ahead of the colours is
dropped before that count. A state that does not fit whole is shown in a
fixed short form (`STALE`, `NO SOURCE`, `NO REPLY`, `BACKLOG`, `CONNECTING`,
`REFUSED`, `UNREACHABLE`), never cut at a word. From 20 columns every state,
or its short form, and the count fit.

| Status | Meaning |
|---|---|
| `RELAY CONNECTING` | Connecting. Before the first acceptance the code is not shown |
| `RELAY UNREACHABLE  <reason>  retry in n s` | No connection: an error code, HTTP status or close code. Retried after 0.5 s doubling to 10 s; back to 0.5 s only after a connection held 10 s |
| `RELAY REFUSED CONNECTION  <reason>  retry in n s` | The relay's limits: HTTP 429 or close 4429 |
| `RELAY REFUSED CONNECTION  close 4400  retry in n s` | The relay closed the share for a malformed message; a fault, not a limit. A third 4400 in a row ends the sharer with `RELAY FAULT`, exit 7; a connection held 10 s between two of them restarts the count |
| `RELAY NO REPLY n s` | A ping unanswered for 2 s or more. At 5 s the socket is dropped and replaced |
| `UPLINK BACKLOG n s` | A frame not handed to the operating system for 1 s or more |
| `WAITING FOR SOURCE` | No packet since the start, or since a halt or stall discarded the table. With no packet accepted 10 s after the start, a line names the port; sender address, port and host firewall are covered under Sender and network |
| `SHARING` | A packet within 3 s, and at least one input confirmed within 3 s |
| `SOURCE STALE` | No packet for 3 s or more, or no input confirmed within 3 s (packets that name no display 1 to 80 confirm none); viewers show NO LINK |
| `events held n` | For 30 s after the QR code is drawn, event lines are held so that none scrolls a row of the code away; they are printed after, in order |
| `senders 2: a, b` | More than one address sending in the last 10 s; each sets the tally |
| `refresh max n s` | Longest interval between confirmations of one display in the last minute, shown from 2 s |
| `refused n` | Packets refused. A line above names the first of each kind from each sender and again its 10th, 100th, 1000th and each later power of ten, as `(n so far)`; TSL 3.1 by name |
| `outside 1-80: n` | Displays outside 1 to 80, not shared |
| `viewers n` | As the relay reports them. `frames paused`: no viewer reported, and either no challenge for 40 s or none since the start, so nothing is sent; it shows from the first report of 0 viewers; a viewer arriving is answered at once |
| `inputs n, m stale` | Displays 1 to 80 heard since the start; stale: unconfirmed for 3 s or more |
| `RED 3  GREEN 5,7  YELLOW 9` | Inputs lit, fresh ones only |
| `packet age n s` | Since the last valid packet, with the pad the published table carries |
| `ages +n s, m s left` | For 240 s after a clock halt every published age carries a settling pad of 1.0 to 2.0 s; the colours, stale count and packet age above include it |
| `no challenge for n s` | Viewers reported, none challenging for over 35 s |
| `SHARE TAKEN OVER`, `CODE REVOKED`, `INVALID CODE` (HTTP 400, 401), `CODE MISMATCH` (HTTP 403, close 4403) | Final, in the app's words. The keep file records it; a restart refuses (exit 5 or 4) until `--resume` or `--new-code` |
| `SOURCE FAILED  UDP port 8900: in use` | Exit 3, before the relay is contacted |
| `RELAY FAULT  relay closed the share 3 times for a malformed message (4400)` | Final, exit 7; see close 4400 above |
| `STOPPED` | Ctrl-C, SIGINT, SIGTERM or SIGHUP; exit 0 |
| `KEEP FILE CHANGED  not written` | The keep file was removed or now holds another code, so this sharer wrote nothing to it; exit 2 |
| `INTERNAL ERROR  <code>` | An error the sharer does not classify, with its code or name; exit 1 |

A final state is written once, by its final line; until that line is
written the status line is empty, and the log form writes nothing for it.

A log line is `time event key=value ...`: the UTC time to the second, an event
name from the table below, and its fields; a value holding a space or a quote is
written as a JSON string. Example: `2026-12-04T19:02:14Z sharing viewers=4
frames=sent challenge_age_ms=12000 inputs=12 stale=0 packet_age_ms=212
packets_refused=0 outside=0 senders=192.0.2.20 refresh_max_ms=1003`. The log
form holds no join link, lamp, camera name or secret. A status event is written
when its name, viewers, frames, inputs, senders or detail change, and at least
once a minute. During a relay outage each failed attempt writes one line, and
the same failure again once a minute. Scripts may match event names and field
names; both are part of the interface.

| Event | Fields | Written |
|---|---|---|
| `start` | `version commit node port addresses from lamp swap names relay keep created` | Once, first |
| `code-kept` | `show` | First start of a new code |
| `new-code` | none | A new code made while running |
| `connecting`, `unreachable`, `refused`, `no-reply`, `backlog`, `waiting`, `stale`, `sharing` | Status fields below | The states of the status table above, in the same order |
| `sender` | `address senders` | An address sends after 10 s without sending, or for the first time |
| `packet-refused` | `address reason count` | A refused packet: the first of each reason from each sender, then at 10, 100, 1000 and each later power of ten. `reason` is `tsl31 short count version cut overrun utf16 sender` |
| `clock-behind` | `behind_ms reference settle_pad_ms` | The monotonic clock fell behind `reference`, `boot` or `wall`, by more than 100 ms: table discarded, TCP connections closed, new session |
| `stall` | `gap_ms` | The event loop stopped for more than 250 ms: table discarded, TCP connections closed, packets dropped |
| `drained` | `dropped` | The receive queue was found empty after a stall or a halt |
| `old-code-revoked` | `created` | The relay accepted the revocation of a replaced code |
| `old-code-pending` | `detail` | A revocation not yet accepted, with the reason |
| `no-packet` | `port` | No packet accepted 10 s after the start |
| `public-address` | `address port` | The sharer listens on a public address |
| `taken-over`, `revoked`, `code-refused` | `detail exit` | Final: close 4409; HTTP 410 or close 4410; HTTP 400, 401, 403 or close 4403. Exit 5, 4, 4 |
| `fault` | `detail exit` | Final: `close 4400`, exit 7 |
| `source-failed` | `detail exit` | Final: the TSL port could not be opened, exit 3 |
| `stopped` | `by` or `signal`, `exit` | Final: `by=key` for Ctrl-C, else `signal=SIGINT`, `SIGTERM` or `SIGHUP`; exit 0 |
| `internal` | `error exit` | Final, exit 1 |
| `keep-changed` | `exit` | Final, exit 2 |

Status fields: `inputs stale packet_age_ms packets_refused outside senders
refresh_max_ms` on every status event, and `viewers frames challenge_age_ms` in
addition once the relay has accepted the share (`frames` is `sent` or `paused`;
a value that does not exist is `-`). A status event adds `detail` and
`retry_ms` (`unreachable`, `refused`), `no_reply_ms` or `backlog_ms`, and,
for 240 s after a clock halt, `settle_pad_ms` and `settle_left_s`. Ages
(`stale`, `packet_age_ms`, the colours listed) include the pad the published
table carries: 50 ms, and the settling pad after a halt.

### Sender and network

- Every display must be repeated well inside 3 s. A sender that sends only on
  change shows NO LINK 3 s after each change. Fresh means that the sender
  repeated it, not that a switcher confirmed it.
- A test datagram, display 1 RED, sent for 2 s:
  `node -e "const s=require('node:dgram').createSocket('udp4');const t=setInterval(()=>s.send(Buffer.from('0a00000000000100d0000000','hex'),8900,'127.0.0.1'),200);setTimeout(()=>{clearInterval(t);s.close()},2000)"`
- Inbound UDP and TCP 8900 from the sender: `sudo ufw allow from 192.168.1.0/24 to any port 8900`;
  on macOS the application firewall asks whether `node` may accept incoming
  connections. Outbound TCP 443 to the relay, direct: `HTTPS_PROXY` is not used.

### As a service

systemd, as a dynamic user with its own state folder:

```ini
[Unit]
Description=Thåst Tally sharer
Wants=network-online.target time-sync.target
After=network-online.target time-sync.target

[Service]
ExecStart=/usr/bin/node /opt/tsg-tally-relay/share/cli.js --keep %S/thast-tally-share/code.json --log
DynamicUser=yes
StateDirectory=thast-tally-share
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=2 4 5 7

[Install]
WantedBy=multi-user.target
```

The code on a terminal: `sudo node /opt/tsg-tally-relay/share/cli.js --keep /var/lib/thast-tally-share/code.json --show`.
A new code: stop the service, `--new-code` with the same `--keep`, start it.
Exit 6 is not exempt from restart: the service starts once the sharer
holding its keep file stops; 5 s between starts stays inside systemd's
default start limit.
Run as root, `--new-code` keeps the file's owner.

launchd (a LaunchAgent; not verified on macOS):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>se.thast.tally-share</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/Users/operator/tsg-tally-relay/share/cli.js</string>
    <string>--log</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>/Users/operator/Library/Logs/thast-tally-share.log</string>
</dict>
</plist>
```

launchd cannot exempt exit codes. After exit 4 or 5 each restart refuses on
this machine from the keep file's record, without contacting the relay.
After exit 7 nothing is recorded: each restart, 60 s apart, makes up to
three connection attempts and ends again.

### Safety on a general-purpose computer

- A display's confirmation is the arrival of the packet naming it. Every
  frame carries it unchanged, so a quiet source ages out at the viewers by
  itself. Observed against the Worker in a local runtime, 04/12/2026: RED
  ended 2819 ms after the last datagram.
- Every age carries 50 ms more than measured. Linux disciplines the
  monotonic clock (NTP daemons up to 500 ppm), beyond the 200 ppm a viewer
  allows for. chronyd slews faster unless limited (83 333 ppm by default):
  on Linux the sharer refuses to start, exit 2, while a process named
  `chronyd` runs and its configuration file (its `-f` option, else
  `/etc/chrony/chrony.conf` or `/etc/chrony.conf`, with the files named by
  `include` and `confdir`) sets no `maxslewrate` of 500 or less, or cannot
  be read. Add `maxslewrate 500` and restart chronyd. The check runs once,
  at the start, and reads `/proc`; where that hides other users' processes
  it finds nothing. Other time daemons and other systems are not checked.
- A halt of the monotonic clock (suspend, a closed laptop lid) is found by
  comparing it at every read, before anything is stamped or sealed, with a
  clock that counts time asleep: the table is discarded and a new session
  begins. On Linux that clock is the boot clock (`CLOCK_BOOTTIME`, read from
  `/proc/uptime`), which a time daemon never steps. Elsewhere it is the wall
  clock: a forward step of more than 100 ms (a manual date change, chrony
  `makestep`) then reads as a halt and has the same effect, and a backward
  step during a suspend can hide it. Not supported:
  hosts whose two clocks halt together, such as a paused virtual machine or
  WSL2 on a sleeping laptop (WSL2's default NAT also keeps LAN UDP out).
  Never restore a running sharer from a snapshot, or clone one: the same
  session would repeat its nonces.
- For 240 s after a halt every age carries a further 1 s, plus 100 ppm of
  the time asleep (2 s at most). A machine wakes with its clocks up to a
  second short, and a time daemon then slews both clocks fast together,
  which no comparison of the two can see; viewers anchor the new session
  during that slew. The pad covers a correction of up to 1 s completed
  within 120 s of the wake. In that period a display is shown only while
  its confirmation is under about 2 s old: a sender that repeats less often
  shows NO LINK between repeats.
- Every packet is stamped with the last instant the receive queues were
  known empty, not the instant it is read. A packet that waited in the queue
  while the event loop was stopped (SIGSTOP, swap), for any length of time,
  is placed older than it is, never more recent: a stall shortens a colour
  and never lengthens it. In ordinary running this adds up to one 50 ms
  tick to an age. A stop of more than 250 ms also discards the table, and
  packets are dropped until a turn of the loop reads nothing.
- On every discard, a halt or a stall, every TCP connection from a sender is
  closed, and a connection accepted while packets are dropped is closed
  unread. What a TCP sender held back behind the closed receive window
  arrives after the receive queue was found empty, and would otherwise be
  read as fresh. A sender that connects again sends its current state; one
  that does not leaves the viewers at NO LINK.
- One sharer per code. A second on the same keep file or port stops on this
  machine. A copy of the keep file elsewhere takes the share over; the older
  sharer exits 5 and stays down.

Residual risk: version 1 frames are authenticated by the room secret, not
signed. Whoever holds the code and also controls the relay can forge a
colour. The keep file holds the publisher token and the room secret (JSON,
mode 0600) for the life of the code; a copy through a backup, Syncthing or
scp can take the share over and publish. Replace the code when a copy may
have travelled. Signing would not close this: its key would sit in the same
file. TSL itself has no authentication: any host that reaches the port sets
lamps and names; a line names any public address the sharer listens on.

### Not included

No ATEM source. No proxy, no IPv6 listener, no TLS exception (it refuses to
start with `NODE_TLS_REJECT_UNAUTHORIZED=0`). The tests last ran on Node.js
26.13 (04/12/2026); an earlier round also ran them on 24.22. Not verified:
macOS, Windows, Node.js 22, npx from GitHub (run from a local copy of this
tree only), a phone scanning the terminal's code (decoded by an independent
decoder only), the Linux console's rendering of the code (SGR 38;5;16 and
48;5;231, U+2580), a real suspend.

### Third-party code

`share/vendor/qrcodegen.js` is QR Code generator 1.5.0 by Project Nayuki,
MIT licence (in its header), unchanged; `test/share.qr.test.js` pins its
SHA-256.

## Licence

MIT; see `LICENSE`.
