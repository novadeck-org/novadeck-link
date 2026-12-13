// SPDX-License-Identifier: GPL-3.0-or-later
// The loader's screens: a title, a few lines, and what the person can do. Built with DOM calls
// only, so nothing from a link or the computer is ever read as markup. They're drawn as the
// Novadeck app's own sign-in screen is (loader.css): a busy screen runs its line under the words.

import { handler, requestPair, requestUnpair } from "../../../client/src/guest/phone.ts"

export type Action =
  | { readonly label: string; readonly run: () => void; readonly primary?: boolean }
  | { readonly label: string; readonly href: string; readonly primary?: boolean }

export type Screen = {
  /** A stable name, for tests: `data-screen` on the main element. */
  readonly id: string
  readonly title: string
  readonly lines?: readonly string[]
  readonly actions?: readonly Action[]
  /** Runs the waiting line under the words. */
  readonly busy?: boolean
  /** Extra content below the lines, such as the paste box or the camera. */
  readonly extra?: HTMLElement
}

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<"className" | "textContent" | "id", string>> = {},
  children: readonly (Node | undefined)[] = [],
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag)
  Object.assign(node, props)
  for (const child of children) if (child) node.append(child)
  return node
}

export { element }

export const show = (screen: Screen): void => {
  const main = document.getElementById("main")
  if (!main) return
  main.dataset["screen"] = screen.id
  const wait = screen.busy ? element("div", { className: "wait" }) : undefined
  if (wait) {
    wait.setAttribute("role", "progressbar")
    wait.setAttribute("aria-label", screen.title)
  }
  const actions = [...(screen.actions ?? [])]
  if ((!screen.busy || screen.id === "waiting") && handler() && location.search !== "?signOut") {
    if (!actions.some(action => "run" in action && action.run === requestPair)) actions.push({ label: "Pair", run: requestPair })
    actions.push({ label: "Unpair", run: requestUnpair })
  }
  main.replaceChildren(
    element("h1", { textContent: screen.title }),
    ...(screen.lines ?? []).map((line) => element("p", { textContent: line })),
    wait ?? document.createTextNode(""),
    screen.extra ?? document.createTextNode(""),
    element(
      "div",
      { className: "actions" },
      actions.map((action) => {
        if ("href" in action) {
          const link = element("a", { className: action.primary ? "button primary" : "button", textContent: action.label })
          link.href = action.href
          link.rel = "noreferrer"
          return link
        }
        const button = element("button", { className: action.primary ? "primary" : "", textContent: action.label })
        button.type = "button"
        button.addEventListener("click", action.run)
        return button
      }),
    ),
  )
  document.title = `Novadeck · ${screen.title}`
}

/**
 * A line that changes in place, such as a file count, and how far along it is (0 to 1), which
 * turns a busy screen's waiting line into a bar that fills.
 */
export const progress = (text: string, done?: number): void => {
  const main = document.getElementById("main")
  let line = main?.querySelector<HTMLParagraphElement>("p.progress")
  if (!main) return
  if (!line) {
    line = element("p", { className: "progress" })
    main.querySelector("h1")?.after(line)
  }
  line.textContent = text
  const wait = main.querySelector<HTMLDivElement>(".wait")
  if (wait && done !== undefined && Number.isFinite(done)) {
    const value = Math.min(1, Math.max(0, done))
    wait.dataset["filling"] = ""
    wait.style.setProperty("--done", String(value))
    wait.setAttribute("aria-valuenow", String(Math.round(value * 100)))
  }
}
