# Privacy

Draft: the relay's part only. The rest (Cloudflare's processing, retention, roles) is written with
the design's §9 and the lawyer's answers.

## Who can see which computers are online

A wildcard slot appears in DNS and TLS's server name as `<slot>.novadeck.link`.
Several computers can share that slot. Anyone who knows it can open an r1 guest
connection with a random knock. The relay sends `waiting` when no host is live
and closes with `4002 unknown-phone` when a host is live but none matches.
That reveals whether at least one host is online. Someone who already knows a
particular knock can check that host's availability.

## What the relay sees

The relay sees a knock derived from each host's public key and can recognize
reconnections during a run. With `open any` it sees the knocks a guest offers
together and their order. That can reveal which computers belong together and
which the guest prefers, even when some are offline.

The relay discards the offer after selection or refusal. Only the selected knock
stays on an addressed socket. The relay keeps no list of machines in storage,
puts no knock in a URL and writes no offer to logs. Runner and phone identifiers
remain inside the encrypted channel. The relay cannot read pins or session data.

The phone can keep a machine's display name with its live pin in IndexedDB.
The name comes from the authenticated wire handshake and helps identify an
offline machine. Removing that key drops its name. The guest includes no
machine name in relay requests or in messages to the native shell.

IP addresses, timing, reuse of a host key or a move at a single origin can link
slots. A rebind header includes the expected previous slot. The sizes and timing
of encrypted pin updates can suggest a change in membership or its extent.

## What Cloudflare records for the relay (probe P6, 2026-12-07)

Checked on the novadeck.link test deploy (Worker `novadeck-link`, Workers Logs and observability
off, Logpush off, no tail consumers), with read-only API and GraphQL queries. This is what our own
account can see. Cloudflare's internal logs are outside it, and are covered by its own privacy
policy.

- **The Worker's settings** say what we turned off: `observability: null`, `logpush: false`,
  `tail_consumers: null`. The relay itself writes no logs (it makes no `console` calls).
- **Worker analytics** (`workersInvocationsAdaptive`, the dashboard's Worker metrics) are counts:
  requests, errors and subrequests by data centre (`coloCode`), outcome (`status`, e.g.
  `clientDisconnected`), response status, event type and script version. No IP address, URL,
  hostname, slot or header is a field there.
- **Durable Object analytics** (`durableObjectsInvocationsAdaptiveGroups`, `…PeriodicGroups`) carry
  the object's **name, which is the slot**, plus its object id, data centre, invocation type and
  outcome, request and message counts, active time and storage use. So the account's analytics
  list which slots were used, and when, to the minute. No IP address, URL or header. (The rows
  showed up about 14 minutes after the traffic.)
- **Zone HTTP analytics** (`httpRequestsAdaptive`, `…Groups`, and the security events in
  `firewallEventsAdaptive`) **do have per-request fields**: client IP, hostname (which is the slot),
  path, query, user agent, referer, country, ASN, TLS details and Ray ID. Our token can't read
  them (it lacks Zone Analytics Read), but the zone's owner can, in the dashboard's Analytics and
  Security views, for the zone's retention period. So, for anyone with access to the account,
  Cloudflare's analytics tie a connecting IP to a slot and a time. That's the same fact the relay
  sees, kept by Cloudflare.
- **Request headers** aren't a field in any of these datasets, except user agent, referer and
  `X-Requested-With`. `Novadeck-Tunnel-Admit` (with the owner secret in owner mode) and
  `Novadeck-Tunnel-Pair` never appear in analytics. They would appear in Workers Logs (request
  headers are part of an invocation's log) or in a Logpush job that adds custom header fields;
  both are off.
- **Not checked, for lack of scopes:** whether any Logpush job exists (Logs Read, account and
  zone), what Workers Logs holds (Workers Observability Read), and the zone's HTTP and security
  analytics (Zone Analytics Read).
