# loader

The relay-served first page for the tunnel (design §1 and §6, Novadeck's
`architecture/tunnel-design.md`). GPL-3.0-or-later.

| Path on the slot's origin | What |
| --- | --- |
| `/` | The loader page: reads `#t1.<host key>.<code>` and clears it, checks `/version`, registers the service worker, pairs through `/client.js`, fetches the computer's build, opens `/app/`. |
| `/client.js` | The channel library's guest role (`@novadeck/link-client/guest`), bundled. The app imports it too. |
| `/loader/recovery.js` | Scanner, interrupted pairing and recovery screens, loaded on demand. |
| `/loader/sign-out.js` | Dedicated native sign-out after confirmation, loaded only at `/?signOut` in the shell. |
| `/loader/failover.js` | Selects the remaining eligible hosts after a failed attempt. |
| `/loader/rebind.js` | Clears the previous slot’s data on a single-origin rebind. |
| `/sw.js` | The service worker, scoped to `/app/`: serves the app's files from Cache Storage with the headers the host's manifest gives them. |
| `/loader/*` | The page's script, style, QR decoder, web app manifest, and the viewer frames at `/loader/viewer-frame/<sha256>.html`. |
| `/app/*` | Never the relay's: when one reaches it, no service worker took it, and it answers `302 /?from=app` so the loader can say "open this in your browser". |

## For the relays

`pnpm build` writes `dist/serve.js`, a module with no I/O:

```ts
import { configureLoader } from "@novadeck-link/loader/serve"
const { loader, serveLoader } = await configureLoader(process.env.RELAY_POLICY)
// Every GET/HEAD outside /version and the relay protocol paths:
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

## What the address says of pairing

The loader writes what became of pairing into its own address with `history.replaceState`, for
whatever holds the page and can see its address but nothing in it. The Novadeck app keeps a
computer in its list on the first, and lets a half-added one go on the second. It changes nothing
the loader does, and a reload clears it.

- **`/?paired`**: this browser holds a key the computer took. Set once a sign-in succeeds, once a
  pending key settles, and on every later visit that finds the key, before the app opens.
- **`/?unpaired`**: it's certain no pairing came of this try, and this browser holds no key:
  - the computer answered a sign-in and didn't take it (the code expired, was spent or is wrong,
    or the computer refused the phone or couldn't check its key), and no key is held. Not after
    `known-key`, where the computer said both that it holds the key and that it doesn't;
  - the computer answered that it doesn't take the pending key (`settle()`'s `rejected`: it never
    got it, signed it out, or couldn't check it), and no earlier key is held;
  - the page opened with no link, and the store, read, holds no pin and no key. Not on a visit
    that just cleared a single-origin relay's old data: there it's the relay that says so.
- **Nothing** for anything unclear, which the next visit settles: a dropped connection, a computer
  that's away, a pending key not yet answered for, a store that can't be read or written.

A failed pairing again on a phone that's already paired says `/?paired`: it still is.

Before spending a new code the loader asks the original computer about a pending key, even
when the phone still has an older active key. A lost reply can mean pairing succeeded.
**Try again** checks with the issuer. **Pair again** asks for confirmation before removing
only that attempt. A local reset cannot revoke it on the computer. The warning survives a
reload until acknowledged, and resetting never sets `/?unpaired`. Each try clears the
previous mark. A successful pairing from the scanner sets `/?paired`.

## Choosing a build source

The loader requires API 2 and offers only channel 2. An older runner gets an update
message before any code is spent. The first open clears an older browser store and
asks for a fresh pairing. The guest prefers the pairing machine or
the previous successful build source, and can try another pinned machine on the same
origin. The relay selects a route. The client checks that machine's own Noise key.
See [Shared origin and machine pins](../client/README.md#shared-origin-and-machine-pins).

Every new source needs its own build check with the active service worker. A policy
refusal can offer a previous build only if the worker still authorises it. When all
machines are offline, a returning phone can open the same verified cache. With no
cache the page offers a retry and keeps the device and pins.

## The tap before pairing

A link or a scanned code for a computer this browser has never met isn't acted on by itself. The
loader first shows its own screen, **"Connect this phone to a computer?"**, with "Only continue if
it's your own computer. If someone sent you this link, close this page." and one button,
**Connect**. Until that tap the page opens no connection: no knock, no handshake, and the code
isn't sent. So a visit with no interaction (a link preview, a crawler, a page opened by someone
else's link and closed) doesn't spend the code or reach the computer. It's friction, not a wall.

- **The words are the loader's own.** Nothing on that screen comes from the link, the relay or a
  computer, and it shows no name.
- **A computer this browser knows skips it**, on a positive read of its pin only. A store that
  can't be read is neither known nor unknown: it goes to the storage screen, never to sign-in.
- **Try again after the tap doesn't ask twice**: the tap covers that link for as long as the page
  stays. Two taps on Connect start one sign-in.
- **The Novadeck app's own Add skips it, once.** The app has asked on its own Add screen, and
  opens its view at `/?add#t1.…`. The loader takes `?add` only when the user agent carries
  `NovadeckApp/1`, only on the first page this view has loaded for this origin (the session's
  storage says so; where it can't be read, it isn't the first), and only for the link that page
  was opened with. A later navigation to this
  address, a link pasted or scanned on the page, a deep link without `?add`, and `?add` in any
  browser all get the tap.
- **What the app owes for that.** The page can only tell "first for this origin": a view that
  was at one computer's address and is sent on to another's with `?add` is on a first load
  there, and nothing the page can read gives that away. So the app keeps each view on its own
  computer's origin, as its design says. And a native path that opens a fresh
  view from an address it was handed (a deep link, an app link) never passes `?add` through:
  a fresh view's first load with it is waived.

In the app (`NovadeckApp/1`) the loader also never offers "Open in Chrome" or a link to copy to
another browser, says nothing of adding to the home screen, names the phone
"Novadeck app on Android" (or iPhone, iPad), and its storage screen speaks of the phone's
storage, not of a browser or a private window.

## Pair and Unpair in the phone app

The top page sends fixed text to `window.novadeck` on Android (reply in
`onmessage`) or `window.webkit.messageHandlers.novadeck` on iOS (reply
by promise). Pair asks for `1 pair`. Unpair asks for `1 unpair` and leaves
confirmation to the shell. The [guest](../client/API.md#guest-role-clientjs)
also reports an authenticated move or revocation of the active phone,
including a revocation on cold start. The shell checks the live main frame
and its origin for every request.

After confirmation, the shell opens a dedicated view at `/?signOut`.
The loader preserves that exact URL and sends `1 signOut`. Only the reply
`1 authorized` in the same live view permits opening the stored guest and
calling `guest.signOut()`. The loader reports `1 told` only for `told: true`
without an outstanding warning. It reports `1 empty` only after a single
transaction finds no active or pending device, sign-out fence or unresolved
warning for the origin. Only a new, never-permanent row can retire on that
answer without a warning. A previously paired or restored row treats it as
unconfirmed. Other failures give `1 unconfirmed`. Without authorization the loader
leaves the key alone. The deadline for opening the guest and finishing both
encrypted requests is 27 seconds from page load. At that deadline the page
reports `1 unconfirmed` once. Native treats a missing result as unconfirmed
after 30 seconds.

When waiting for a build without a usable cache, the loader can name the
sole live machine from `guest.hosts()`. It renders that local label as text.
Unknown and ambiguous targets get generic advice. Links supply no labels.

## Whose words a refusal shows

On a relay that opens only release builds, nothing a computer or a relay sent is shown as it came,
and no raw error text either. Each refusal has a bounded reason code, and the code picks one of the
loader's own sentences in `src/page/words.ts`; a code it doesn't know gets the plain one.

| What was refused | The code | From |
| --- | --- | --- |
| a sign-in | `code`, `known-key`, `bad-proof`, `refused` | `signIn`'s reason (a `refused` answer's `words` aren't shown) |
| a pending key | `unknown`, `refused`, `bad-proof` | `settle`'s `rejected` reason |
| a build | `policy`, `invalid` | the worker's `BuildRefused` code |
| the camera | the error's name | `getUserMedia` |
| storage | `storage` | a `LinkError`'s kind |
| a close | its number, and its reason's first word when contract 1 or 2 names it | the Ending |

A relay says which it is in `/version`'s `policy.mode`. Only `any` (a relay that opens any build,
as a self-hosted one may) shows a computer's own words and an error's own text. `release`, and a
list of the keys a relay takes, keep to the loader's.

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

Both browser suites take `test` from `test/steady.ts`, not from Playwright. On a busy machine,
about one in a hundred times, Playwright's WebKit never finishes the first page load of a new
browser context: the server answers the page in full and WebKit asks for nothing the page links
to. The same page loads on a second try, so on WebKit `steady.ts` starts a load again, once, when
it hasn't finished in ten seconds, and the test's annotations and output say it did. It covers
every page of the test's `context`; a test that makes another context passes its pages through
the `steady` fixture. A failed test in the stub suite also prints what reached the stub
("stub saw").
