# Thåst Tally relay

A Cloudflare Worker that passes tally from a sharing device to the devices
that scanned its code. Frames are encrypted end to end; the relay holds no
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
npm test                 # protocol, delay guard, pages; no dependencies
npx wrangler dev         # the relay on this machine
npx wrangler deploy      # to your own Cloudflare account
```

The room tests run in a local Workers runtime when an installed Wrangler is
named; without the variable they are reported as skipped:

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

## Licence

MIT; see `LICENSE`.
