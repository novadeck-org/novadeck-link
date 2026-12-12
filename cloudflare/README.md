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

## Moving to r2

1. Deploy the reservation ownership fix, then the reader that accepts both
   attachment formats and checks the verified secret again in the object.
   It still advertises r1. Keep the same object namespace and binding.
2. Before activating the r2 front, confirm the reader is live. Configure a
   **single** zone rate rule per IP for both URI path prefixes, `/r1/` and
   `/r2/`, including ordinary requests. The default is 50 per 10 seconds.
   Local Wrangler cannot verify a zone rule.
3. Enable the r2 front only after those checks. Leave at least ten minutes
   between routine builds. Check that `/version` reports `["r1","r2"]`,
   `configured: true` and the desired `maxHosts`. Loader channel support is
   separate. A control on either path can serve guests on both.
4. To roll back, restore the reader build. Older objects cannot interpret r2
   instructions or v2 attachments. Keep the admission guard during recovery
   and secret changes.

Set `MAX_HOSTS` to a decimal integer from 1 to 65, default 16. The limit covers
distinct hosts with a control or surviving pair per slot. `503 slot-full` means
a new host must wait for room or a higher limit. Existing hosts can reconnect.
The Node build reads the same environment variable and enforces the combined
IP rule in process. See `PROTOCOL.md` §§1.12–1.17.

## Deploys from CI (only on the owner's go)

`.github/workflows/deploy.yml` deploys by hand only: Actions → Deploy → Run workflow on main, or
`gh workflow run deploy.yml` for main's head and `gh workflow run deploy.yml -f commit=<sha>` for a
given commit on main (a routine rollback is the commit before). It resolves the commit, runs CI on it, builds the
loader on a runner that never holds a credential, then installs with `--ignore-scripts` on a fresh
runner. It extracts main's deploy scripts, policy parser and smoke check, and runs them against the
selected artifact. The token exists in a file for the deploy step and is removed before the smoke
check. Wrangler runs with that token; the frozen lockfile bounds its dependencies. The workflow is
inert until the repository's `novadeck-link`
environment holds `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; without them the deploy job
stops with a notice. The token's scopes are the table below.

- **Only commits on `main` deploy,** from a run on `main`: the workflow checks both, and checks the
  commit again on the runner that deploys it. `/version` shows the commit deployed.
- **A given commit runs with main's workflows and deploy tools.** Main's `policy/relay.json` applies
  to every artifact, including rollbacks. An artifact without a supported policy format is refused.
  GitHub's deployment record names main's head; the run's summary and `/version` name the commit
  deployed.
- **The owner's go is the environment's:** the `novadeck-link` environment takes deployments from
  `main` only and holds each run for its required reviewer, the owner. Keep the secrets there, not
  at the repository level, where every workflow would see them.
- **Spacing is ten minutes from the last deployment.** A verified policy-only change skips it.
  The scripts refresh main and recheck the live policy immediately before deployment, after the
  wait and DNS work. If the refreshed policy no longer qualifies for the shortcut, spacing applies
  and the final policy check runs again. A `wrangler secret put` also counts as a deployment.
- **An unreadable live `/version` stops deployment.** During an outage, the workflow's
  `allow_unreadable_version` input accepts a reason, recorded in the run. The equivalent script
  option is `--allow-unreadable-version "reason"`. Readable revision and digest conflicts still
  stop the deploy.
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
policy_snapshot=$(mktemp)
POLICY_SNAPSHOT="$policy_snapshot" cloudflare/scripts/deploy.sh ~/.config/tunnel-test/cf.env
pnpm --filter @novadeck-link/contract-tests exec node scripts/smoke.ts --commit "$(git rev-parse HEAD)" --policy "$policy_snapshot"
```

`deploy.sh` installs and builds, or accepts an already-built artifact with `--built`. It checks
main's policy format against `loader/dist/policy-format.json`, refuses a policy older than the live
revision, and requires identical policy bytes at an equal revision. It runs a bundle check, applies
the spacing, and creates the DNS record if needed. Immediately before deploying it refreshes main
and checks the live policy again. The final policy bytes, including any trailing newline, become
both the `RELAY_POLICY` variable and the smoke-check snapshot. `--dry-run` stops after the policy
and bundle checks.

The policy starts in `any` mode. Its public keys, version floor and revoked build ids live in
`policy/relay.json` on main. Keep `RELAY_POLICY` out of `wrangler.jsonc`; a relay without a valid
policy serves its refusal page in place of the loader and worker.

`smoke.ts` takes a fresh throwaway slot on `https://{slot}.novadeck.link` and checks `/version`,
`/r1/state` and the loader's `/`; a host's admission and `ping`; a guest's knock and a pair with
`ready` on both; 1 MiB each way with receipts; and a close crossing, with how late the close frame
and the connection's end came. It prints a JSON report and exits 1 on any failure. The version
check waits for the deployed commit and the snapshot's policy format, revision and SHA-256 digest.
It makes up to three reads at 180-second intervals, honoring a longer `Retry-After`, so an old edge
replica cannot pass the smoke check. `--commit` defaults to HEAD and `--policy` defaults to the
bytes on `origin/main`. `--origin 'https://{slot}.example.net'` points it elsewhere.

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
