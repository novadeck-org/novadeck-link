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
