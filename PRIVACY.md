# Privacy

Draft: the relay's part only. The rest (Cloudflare's processing, retention, roles) is written with
the design's §9 and the lawyer's answers.

## What anyone can learn about a computer from the relay

**Whether a computer is online.** A computer's slot is public: it's the hostname
(`<slot>.novadeck.link`), so it shows in DNS lookups and in TLS's SNI. Anyone who knows a slot can
open a guest connection with any knock and see how the relay answers:

- `waiting`: no host for that slot is connected (or its connection is stale);
- `4002 unknown-phone` at once: a host is connected, and the knock isn't its own.

So a stranger can learn when a computer is online, and how often, but nothing else: not who owns
it, not which phones are paired, and nothing that passes between them (that's end-to-end
encrypted, contract 2). This comes from how a relay must work: it has to tell a waiting phone that
the computer isn't there yet. Novadeck accepts it rather than hide it (PROTOCOL.md §1.6, review
L12).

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
