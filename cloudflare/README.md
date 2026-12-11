# The relay on Cloudflare

`wrangler.jsonc` has three setups: the top level is a self-hoster's relay (owner mode, single
layout, `workers.dev`; `../PROTOCOL.md` §1.17), `--env dev` is for local runs, and
`--env novadeck-link` is ours.

A stateless Worker front and one Durable Object per slot (the single layout uses one object), with
hibernating sockets. The protocol code is `relay/`'s, unchanged: `src/worker.ts` only adapts it to
the Workers runtime. Contract: `../PROTOCOL.md` (contract 1). Settings: §1.12 there, as Worker vars
(`ADMIT_SECRET` as a secret). Set `LOADER_STUB=1` to serve the stub page instead of the bundled
loader.

## Build and run locally

```sh
pnpm install && pnpm -r build        # the Worker bundles ../loader/dist/serve.js
pnpm --filter @novadeck-link/relay-cloudflare dev   # wrangler dev --env dev on http://{slot}.localhost:8789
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
- A closed hibernatable socket's TCP connection stays open until the object sleeps (~10 s). That's
  `wrangler dev` only: production ends it within tens of ms (the smoke check's close-lag steps).
  The suite's ws clients use a 2 s `closeTimeout` so local runs stay fast (PROTOCOL §1.13).
- `wrangler dev` restarts drop every socket, as deploys do on Cloudflare. So settings changed under
  live sockets can't be reached locally; the Node build tests that path.

## Deploys from CI (only on the owner's go)

`.github/workflows/deploy.yml` deploys by hand only: Actions → Deploy → Run workflow on main, or
`gh workflow run deploy.yml` for main's head and `gh workflow run deploy.yml -f commit=<sha>` for a
given commit on main (a routine rollback is the commit before). It resolves the commit, runs CI on it, builds the
loader on a runner that never holds a credential, then on a fresh runner: install with
`--ignore-scripts`, the token written to a file for `scripts/spacing.sh` (waits until the last
deployment is 10 minutes old) and `scripts/deploy.sh --built`, removed again before the smoke check.
Wrangler itself runs with the token, as any deploy must; the frozen lockfile bounds what that is. It's inert until the repository's `novadeck-link`
environment holds `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; without them the deploy job
stops with a notice. The token's scopes are the table below.

- **Only commits on `main` deploy,** from a run on `main`: the workflow checks both, and checks the
  commit again on the runner that deploys it. `/version` shows the commit deployed.
- **A given commit runs with main's workflows,** CI and deploy steps alike, not its own. A rollback
  to before a change in them (a new CI step, a script's interface) can fail on that; deploy that one
  with `scripts/deploy.sh` instead. GitHub's deployment record names main's head; the run's summary
  and `/version` name the commit deployed.
- **The owner's go is the environment's:** the `novadeck-link` environment takes deployments from
  `main` only and holds each run for its required reviewer, the owner. Keep the secrets there, not
  at the repository level, where every workflow would see them.
- **What it doesn't do:** the design's exemptions from the spacing, a setting-only deploy such as
  drain and an incident's forced update or rollback, stay a manual `scripts/deploy.sh` on the
  owner's go. A `wrangler secret put` counts as a deployment, so the next run waits 10 minutes.
- **Runs in quick succession:** one deploy runs at a time. A third run while one runs and one waits
  cancels the waiting one, and the newest deploys.

## The test deploy (only on the owner's go)

Open mode, wildcard layout on `novadeck.link`: Worker `novadeck-link`, route `*.novadeck.link/*`,
and DNS `*.novadeck.link AAAA 100::` (proxied). Universal SSL already covers `*.novadeck.link` (P5).
The token and account come from an env file (mode 600) holding `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`; the scripts read it themselves, run wrangler on a scratch HOME, and never
print the token.

From the repo root, on a committed tree (the deploy's `COMMIT` is the git sha):

```sh
cloudflare/scripts/deploy.sh ~/.config/tunnel-test/cf.env
pnpm --filter @novadeck-link/contract-tests exec node scripts/smoke.ts
```

`deploy.sh` runs `pnpm install --frozen-lockfile` and `pnpm -r build`, a bundle check
(`wrangler deploy --dry-run`), creates the DNS record if it's missing, then
`wrangler deploy --env novadeck-link --var COMMIT:<sha>`. Run it again to redeploy.

`smoke.ts` takes a fresh throwaway slot on `https://{slot}.novadeck.link` and checks `/version`,
`/r1/state` and the loader's `/`; a host's admission and `ping`; a guest's knock and a pair with
`ready` on both; 1 MiB each way with receipts; and a close crossing, with how late the close frame
and the connection's end came. It prints a JSON report and exits 1 on any failure. It retries
`/version` for a minute, since a new route can answer error 1104 for ~10 s (P5).
`--origin 'https://{slot}.example.net'` points it elsewhere.

Removing it all: `cloudflare/scripts/teardown.sh ~/.config/tunnel-test/cf.env` deletes the Worker
with its Durable Object namespace (every slot's state), the route if it outlived the Worker, and the
DNS record, then lists the routes and records left on the zone.

API token (custom, the account that holds `novadeck.link`):

| Scope | Level | Why |
| --- | --- | --- |
| Account · Workers Scripts | Edit | upload the Worker, its Durable Object class and migration, vars |
| Zone `novadeck.link` · Workers Routes | Edit | the `*.novadeck.link/*` route |
| Zone `novadeck.link` · Zone | Read | wrangler resolves `zone_name` to the zone id |
| Zone `novadeck.link` · DNS | Edit | the `* AAAA 100::` record (skip it if the owner adds the record by hand) |
| Account · Account Analytics | Read | optional: P4's billing reads (GraphQL) |
| Account · Workers Tail | Read | optional: `wrangler tail` while probing (the relay logs nothing itself) |
