// SPDX-License-Identifier: GPL-3.0-or-later
// Playwright's `test`, with one thing made steady: on WebKit, a page load that stalls is tried
// once more.
//
// What stalls: about one in a hundred times, the first load in a new browser context never
// finishes. The server answers the page's `GET /` in full (the stub's log says `answered 200 /`),
// WebKit asks for none of what the page links to, and `page.goto` waits for a `load` that doesn't
// come. It needs a busy machine, as a CI runner is (here, the browser held to one core), and
// shows on Playwright's WebKit in whichever test comes next, with the stub and with the real
// relay. Sending the page before to `about:blank`, or unregistering its service worker, before
// its context closes doesn't prevent it. The same page loads the same address on a second try:
// every time, in each of the stalls reproduced.
//
// So a load that hasn't finished in `stallAfter` is taken for a stall and started again, once,
// and the test is annotated. A stalled page ran no script, so nothing it would do was done
// twice. A load that is only slow can't be told from a stall: past `stallAfter` it's started
// again too, and that page's script has run twice. A `goto` that names its own timeout is left
// alone.
import { test as base, type Page } from "@playwright/test"

export { expect, type Page } from "@playwright/test"

/** How long a load may take before it's taken for a stall. One that works takes about a second
 *  here, and each takes a share of its test's 30 s (60 s with the real relay). */
const stallAfter = 10_000

/** Makes `page.goto` try a stalled load once more, in any browser. `stalled` hears of each one. */
export const tryStalledLoadsAgain = (page: Page, stalled: (url: string) => void): Page => {
  const goto = page.goto.bind(page)
  page.goto = async (url, options) => {
    if (options?.timeout !== undefined || !/^https?:/.test(url)) return goto(url, options)
    try {
      return await goto(url, { ...options, timeout: stallAfter })
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error
      // Without the fragment: a pairing link's holds its key and code.
      stalled(url.replace(/#.*$/, ""))
      return goto(url, options)
    }
  }
  return page
}

export const test = base.extend<{ steady: (page: Page) => Page; steadyPages: void }>({
  // For a page of a context the test makes itself: `steady(await other.newPage())`. On WebKit
  // only; any other browser's page is handed back as it came.
  steady: async ({ browserName }, use, testInfo) => {
    const note = (url: string) => {
      testInfo.annotations.push({ type: "stalled load, tried again", description: url })
      console.log(`WebKit stalled loading ${url} (${testInfo.title}): tried again`)
    }
    await use((page) => (browserName === "webkit" ? tryStalledLoadsAgain(page, note) : page))
  },
  // Every page of the test's `context`, with no word from the test: the one Playwright makes,
  // or the one a spec puts in its place (signed.spec.ts's persistent one, which opens with a page).
  steadyPages: [
    async ({ context, steady }, use) => {
      for (const page of context.pages()) steady(page)
      context.on("page", steady)
      await use()
    },
    { auto: true },
  ],
})
