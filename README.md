# novadeck-link

The tunnel relay for Novadeck: a phone or browser reaches a computer through a blind relay that
only forwards end-to-end-encrypted bytes. Design: Novadeck's `architecture/tunnel-design.md`.

| Folder | What | Licence |
| --- | --- | --- |
| `client/` | Channel library: negotiation, Noise NK, framing, credit, heartbeat and proof, device key, bootstrap, relay-socket receipts. Used by the phone (`client.js`) and pinned by the runner. | GPL-3.0-or-later |
| `loader/` | The relay-served first page, `client.js` bundle, `sw.js`, viewer frames. | GPL-3.0-or-later |
| `node/` | The relay on Node (`ws`), plus a Dockerfile. | AGPL-3.0-or-later |
| `cloudflare/` | The relay as a Worker plus a Durable Object per slot. | AGPL-3.0-or-later |
| `contract-tests/` | One black-box suite run against both relay builds. | AGPL-3.0-or-later |

`PROTOCOL.md` holds contracts 1 (relay) and 2 (channel). The relay imports nothing from `client/`.

## Relay v1

Check `/version` for `protocols: ["v1"]`, `maxHosts` and `channels`. Hosts connect to
`/v1/host` and wait for `admitted`. Guests connect to `/v1/guest` to open a named host
or offer several pinned hosts in preference order. The selected host dials
`/v1/data` for the pair. Use `/v1/state` for status.

A slot holds 16 hosts by default. Set `MAX_HOSTS` from 1 to 65 to change the limit.
Node limits all requests under `/v1/` to 50 per IP per 10 seconds by default.
On Cloudflare configure the equivalent [zone rule](cloudflare/README.md#relay-v1).

`SECURITY.md`: how to report a finding, and what the relay is trusted with. `PRIVACY.md`: what
anyone can learn from the relay.
