# The relay on Cloudflare

A stateless Worker front and one Durable Object per slot (the single layout uses one object), with
hibernating sockets. The protocol code is `relay/`'s, unchanged: `src/worker.ts` only adapts it to
the Workers runtime. Contract: `../PROTOCOL.md` (contract 1). Settings: §1.12 there, as Worker vars
(`ADMIT_SECRET` as a secret). Set `LOADER_STUB=1` to serve the stub page instead of the bundled
loader.

## Build and run locally

```sh
pnpm install && pnpm -r build        # the Worker bundles ../loader/dist/serve.js
pnpm --filter @novadeck-link/relay-cloudflare dev   # wrangler dev on http://{slot}.localhost:8789
```

Run `wrangler dev` with a scratch `HOME`, so it writes nothing to the real one, the way the tests do.

## Tests

```sh
pnpm --filter @novadeck-link/contract-tests exec env RELAY_TARGET=cloudflare node --test --test-concurrency=1 'test/*.test.ts'
pnpm --filter @novadeck-link/relay-cloudflare test   # build tests: hibernation, restarts
```

Each describe starts its own `wrangler dev` on a free port and a scratch HOME, and ends it by its
process group.

Found under `wrangler dev`:
- A closed hibernatable socket's TCP connection can stay open until the object sleeps (~10 s).
  Clients should act on the close frame (PROTOCOL §1.13); the suite's ws clients use a 2 s
  `closeTimeout`.
- `wrangler dev` restarts drop every socket, as deploys do on Cloudflare. So settings changed under
  live sockets can't be reached locally; the Node build tests that path.

## The test deploy (not done: needs the owner's go)

Open mode, wildcard layout on `novadeck.link`: Worker `novadeck-link`, route `*.novadeck.link/*`,
and DNS `* AAAA 100::` (proxied). Universal SSL already covers `*.novadeck.link` (P5).

```sh
pnpm -r build
cd cloudflare
pnpm exec wrangler deploy --dry-run --env novadeck-link --outdir dist   # bundle check, no account
CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… \
  pnpm exec wrangler deploy --env novadeck-link --var COMMIT:$(git rev-parse --short HEAD)
```

Then add the DNS record (dashboard, or the API with the DNS scope below), and check
`https://<any 26-char slot>.novadeck.link/version`. The first request within ~10 s of a new route
can get error 1104 (P5).

API token (custom, the account that holds `novadeck.link`):

| Scope | Level | Why |
| --- | --- | --- |
| Account · Workers Scripts | Edit | upload the Worker, its Durable Object class and migration, vars |
| Zone `novadeck.link` · Workers Routes | Edit | the `*.novadeck.link/*` route |
| Zone `novadeck.link` · Zone | Read | wrangler resolves `zone_name` to the zone id |
| Zone `novadeck.link` · DNS | Edit | the `* AAAA 100::` record (skip it if the owner adds the record by hand) |
| Account · Account Analytics | Read | optional: P4's billing reads (GraphQL) |
| Account · Workers Tail | Read | optional: `wrangler tail` while probing (the relay logs nothing itself) |

Removing it afterwards: `wrangler delete --env novadeck-link` removes the Worker and its Durable
Object namespace, with every slot's state. Then delete the route if it's still listed on the zone,
and the DNS record (P5 deleted all three and checked).
