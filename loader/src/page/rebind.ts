// SPDX-License-Identifier: GPL-3.0-or-later
// Only single-origin relays need to clear a previous slot.
import { show } from "./screen.ts"
import { deleteEverything } from "./storage.ts"

export const rebind = async () => {
  const saying = setTimeout(() => show({ id: "clearing", title: "Clearing the old computer’s data…", busy: true }), 400)
  try {
    await deleteEverything(() =>
      show({ id: "close-tabs", title: "Close other Novadeck tabs", busy: true, lines: ["This relay now serves another computer. Close Novadeck's other tabs on this phone so this one can clear the old computer's data."] }),
    )
    const channel = new BroadcastChannel("novadeck-link:pins")
    channel.postMessage(null)
    channel.close()
  } finally { clearTimeout(saying) }
}
