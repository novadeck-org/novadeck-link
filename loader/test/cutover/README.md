# Worker cutover acceptance checks

Run the production worker integration suite from the repository root with installed loader
dependencies and Playwright browsers.

```sh
node --test loader/test/cutover/cutover.test.mjs
CUTOVER_BROWSERS=chromium,firefox,webkit node --test loader/test/cutover/cutover.test.mjs
```

The harness bundles `loader/src/sw/sw.ts` with the signed vector's public key and test policies.
It serves that bundle from an ephemeral loopback HTTP server. Each case gets an isolated browser
context. Source bundles are identified by their SHA-256 in the test output. The original worker
and every one of its imports are loaded directly from immutable commit `6c9a7b1` with `git show`.
Its source is bundled separately from the current implementation.

WebKit uses a fresh persistent profile for each context, removed when the context closes. The
genuine-loader cutover check exposed Cache Storage entries disappearing after writes to a reused
named cache in transient WebKit contexts. That check passed in a persistent profile. Set
`CUTOVER_WEBKIT_EPHEMERAL=1` to compare transient contexts with this harness.

The checks cover the following cases.

- The shared vector's exact preflight and activation replies, body digests and response headers
  on two isolated loopback origins. Each expected slot origin's HTTPS/WSS pair maps to the
  corresponding loopback origin's HTTP/WS pair, preserving the narrowing CSP comparison.
- Clean signed preflight and activation, exact file bytes, narrowing document CSP, unlisted path.
- Cache replacement between two reads by one live worker and after worker termination.
- Worker termination between preflight and activation.
- Forged activation ids, signatures and persisted envelopes under `release`, including a cold
  direct navigation.
- Floor and revocation enforcement in preflight and activation.
- Unsigned format-2 state across `any` to `release`, two open tabs, and direct app access afterward.
- Every qualifying tab receiving a replacement document while retaining its verified build,
  including a tab selected to an older still-allowed build. Body digests and lazy chunks
  distinguish the older selection from the current build. Route query and fragment survive.
- A forged cached client selection pointing to a genuine build, with its previously loaded
  unsigned document replaced during policy adoption.
- An online aborted navigation retaining the old document while the active worker refuses its
  disqualified chunks, followed by recovery after a manual reload.
- A deliberately stalled navigation, the worker's bounded activation deadline, and another
  window making progress while that request is held.
- Pending activation reconsidered under the newly activated policy.
- An open tab fetching a chunk after its worker's clock advances five minutes, causing the
  worker's own update check to adopt a tightened floor and navigate the tab to the loader.
- A fresh worker global checking on its first ordinary app activity immediately after the
  previous global's check, coalescing concurrent activity while a check is pending, and
  throttling later activity while the same global remains alive.
- The original format-1 worker serving two direct visits while worker script downloads fail,
  an existing tab going offline and online without navigating, and successful policy adoption
  replacing both documents through `WindowClient.navigate()`.
- An IndexedDB identity sentinel surviving invalid-cache recovery and policy replacement.

The original-worker case has the following observed sequence. Failed update downloads leave
`6c9a7b1` serving the unsigned cache. Both direct visits return its document with status 200. Its
handler-free open tab can fetch its cached chunk offline and again online. Once the format-2
worker with policy revision 2 activates, both documents land on `/?from=policy`. The cache is no
longer current, and a fresh direct app visit lands on the loader. The IndexedDB sentinel remains.

Worker termination and clock advancement use Chromium's available automation interfaces, so those
five cases are skipped on Firefox and WebKit. Monotonic clock advancement checks the elapsed-time branch
without spending five real minutes. The failed-update scenario returns HTTP 503 for `sw.js`.
The fresh-global regression adds a test-only `registration.update()` observer to the production
bundle and controls the observed check's completion. The five-minute integration case uses
native update checks against the loopback server.
Navigation failures use browser request routing to abort or hold the loader request while the
context stays online. A small loader test page bundles production `ensureWorker` and `resumeTarget`,
waiting for activation before using the one-time token to return to the selected build. The
production registration path matters on WebKit, where a simplified captured-active-state wait
left the test page on the bridge without resuming.
The genuine loader's rendering and recovery flow require their own integration check.
Install-event exceptions, actual Android and iOS devices, real production deployment, and real
paired-device records require separate checks. Identity coverage uses synthetic pin and
device-key values in an IndexedDB database.
