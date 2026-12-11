# loader

The relay-served first page for the tunnel (design §1 and §6, Novadeck's
`architecture/tunnel-design.md`). GPL-3.0-or-later.

| Path on the slot's origin | What |
| --- | --- |
| `/` | The loader page: reads `#t1.<host key>.<code>` and clears it, checks `/version`, registers the service worker, pairs through `/client.js`, fetches the computer's build, opens `/app/`. |
| `/client.js` | The channel library's guest role (`@novadeck/link-client/guest`), bundled. The app imports it too. |
| `/sw.js` | The service worker, scoped to `/app/`: serves the app's files from Cache Storage with the headers the host's manifest gives them. |
| `/loader/*` | The page's script, style, QR decoder, web app manifest, and the viewer frames at `/loader/viewer-frame/<sha256>.html`. |
| `/app/*` | Never the relay's: when one reaches it, no service worker took it, and it answers `302 /?from=app` so the loader can say "open this in your browser". |

## For the relays

`pnpm build` writes `dist/serve.js`, a module with no I/O:

```ts
import { configureLoader } from "@novadeck-link/loader/serve"
const { loader, serveLoader } = await configureLoader(process.env.RELAY_POLICY)
// Every GET/HEAD that isn't /version or /r1/*:
const answer = serveLoader(method, pathname)   // { status, headers, body } | null → the relay's 404
// /version's `channels` is loader.channelVersions; `loader` is loader.commit.
```

`RELAY_POLICY` is the exact JSON text of the operator's policy file, including its trailing newline.
Both relays validate it before serving a loader or worker. Without a valid policy, those requests
answer 503 and `/version` reports `policy: null`. The exported unconfigured `serveLoader` also
answers 503. Set `RELAY_POLICY` when running a self-hosted relay. The repository's example
`policy/relay.json` starts in `any` mode. On Cloudflare pass the policy at deployment, outside
`wrangler.jsonc`'s `vars`, so a bare deployment has no policy.

The configured worker contains the complete policy. `/version` names its format, revision, exact
byte digest, mode and key ids. `dist/policy-format.json` records the highest format the artifact
can enforce. Changing a policy requires a new revision.

Every header is already set (CSP, `frame-ancestors`, COOP, `X-Frame-Options`, `nosniff`,
`Cache-Control`). `pnpm build --stub` builds with `test/stub/client.ts` in place of the real client,
into `dist-stub/`, which only the stub tests use.

## The P3 bench

`pnpm build --bench` (or `LOADER_BENCH=1`) also serves `/loader/bench.html`, the channel library's
self-contained throughput page (`client/bench/dist/bench.html`, from `pnpm -C client bench:build`;
`LOADER_BENCH_FILE` names another). Its inline script and style are allowed by their hashes, never
`'unsafe-inline'`. Production builds leave it out.

## The service worker's rules

- The worker verifies the statement, signature, manifest digest, version floor and revocations
  before the first file request. Activation repeats verification under its active policy and checks
  every file. An `any` relay accepts structurally valid unsigned builds and legacy manifests.
  A 64-byte signature with no match among its configured keys is treated as unsigned in `any`
  mode. Release and key-list policies require a matching signature.
- The worker stores format-2 records in Cache Storage and keeps verified manifests in memory.
  Each response uses the exact buffer it just hashed. The served CSP adds a restriction on
  connections and disables form submission and framing alongside the signed policy.
- On adoption the worker reauthorises kept builds and replaces each open app document. An
  authorised tab resumes its selected build through the loader. A withdrawn tab returns to
  the loader. If navigation fails, the already-loaded document may run until closed or reloaded.
  The worker refuses subsequent requests for the withdrawn build.
- The loader waits up to ten seconds for the revision reported by `/version`. Open app tabs
  trigger an update check on the first fetch or message in each worker instance and then at
  most once every five minutes while that instance runs.
  Policy changes apply when the new worker activates and controls the tab.
- In single-origin mode, each navigation to `/app/` reads the relay's bound slot from `/version`:
  a changed slot goes to the loader, which deletes this origin's IndexedDB and caches first (asking
  to close other tabs if one blocks it); an unreachable `/version` gets the offline screen.

## Viewer frames

The relay serves each released Novadeck `viewer-frame.html` by its hash, with its own meta policy
as a header plus `sandbox allow-scripts` (an opaque origin however it's opened), and
`X-Frame-Options: SAMEORIGIN`. A Novadeck release whose frame changes adds it here
first: `node scripts/add-frame.mjs <path>/frontend/ui/public/viewer-frame.html`. Frames stay for
older computers.

## Tests

- `pnpm test`: unit tests (link, manifest, policy, and `dist/serve.js` when built).
- `pnpm test:e2e`: Chromium, Firefox and WebKit against `test/stub/server.mjs`, a stub relay and
  host speaking HTTP to the stub client (WebKit needs `libavif16` on Linux). Per-slot origins are `http://<slot>.localhost:<port>`, single-origin is
  `http://localhost:<port>`.
- `pnpm test:real`: end to end, after `pnpm build`: the real `/client.js` in Chromium, Firefox and
  WebKit, the Node relay (`node/src/main.ts`, on a free port or `RELAY_PORT`, wildcard with
  `ORIGIN=http://{slot}.localhost:<port>`), and `test/real/host.mjs`, a host on the channel
  library's host role serving a small app; `single.spec.ts` runs an owner-mode single-layout relay
  through a rebind. `RELAY_DIR` and `LINK_CLIENT_HOST` point at another relay repo or host role
  entry (a relay that takes a same-minute rebind, contract 1 draft 3 or later), and `pnpm build --client <guest entry>` builds against another client.
- `pnpm test:ci`: what CI runs, after `pnpm -r build`: typecheck, units, then both browser suites on
  Chromium and WebKit (`playwright install --with-deps chromium webkit` first). Firefox stays local.
