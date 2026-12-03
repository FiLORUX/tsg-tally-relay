# Thåst Tally relay

A Cloudflare Worker that passes tally from a sharing device to the devices
that scanned its code. Frames are encrypted end to end; the relay holds no
key and stores no content. The protocol, the delay guard, the limits and the
threat model are in `docs/THAST-TALLY-RELAY-SPEC.md`.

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

## Settings

| Variable | Meaning |
|---|---|
| `MAX_VIEWERS` | Viewers one room admits (40) |
| `APP_IDS` | `TEAMID.bundle.id` list for universal links; empty serves no association file |
| `APP_STORE_URL`, `PRIVACY_URL` | Links on the landing page |
| `CONNECT_LIMIT` | Optional rate limiting binding per client address |

The Cloudflare allowances are per account: a public relay shares them with
every other Worker there. See the specification, §7.
