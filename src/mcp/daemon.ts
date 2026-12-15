import type { Config, Profile } from "~/config.ts"
import { tmux } from "~/detect/panes.ts"
import { allowedProfiles } from "~/privacy.ts"
import { rexMux } from "~/threads/live/rex.ts"
import { tmuxMux } from "~/threads/live/tmux.ts"
import { type Running, underCodexServer } from "~/threads/running.ts"
import { threadKey } from "~/threads/thread.ts"
import { profileKey } from "~/usage/cache.ts"

type Placed = (
  profiles: Profile[],
) => Promise<Pick<Running, "paneByThread"> & Partial<Pick<Running, "sharedTitle">>>
export interface Muxes {
  rex: Placed
  tmux: Placed
  /** The TMUX a process in this tmux pane would have */
  tmuxEnv: (pane: string) => Promise<string | undefined>
}

const muxes: Muxes = {
  rex: (profiles) => rexMux.seen(profiles),
  tmux: (profiles) => tmuxMux.seen(profiles),
  async tmuxEnv(pane) {
    const { ok, out } = await tmux(
      "display-message",
      "-p",
      "-t",
      pane,
      "#{socket_path},#{pid},#{session_id}",
    )
    return ok && out.trim() ? out.trim().replace(",$", ",") : undefined
  },
}

type Found = { mux: "rex"; block: string } | { mux: "tmux"; pane: string; tmux: string }

let probing: Promise<Found | undefined> | undefined
let unplaced = false

/** Whether a Codex daemon's thread shows in no Rex tab or tmux pane, or in more than one */
export const callerUnplaced = () => unplaced

/**
 * A Codex app server, like the shared daemon, starts one senu MCP per thread with the server's
 * environment: the tmux pane or Rex tab the daemon started in, not the thread's. Find the calling
 * thread's tab or pane on every call, since a thread can be resumed elsewhere while its helper
 * lives on, and act from there, as if senu had started there.
 */
export async function adoptCallerTab(
  config: Config,
  threadId: string | undefined,
  env = process.env,
  hosted = underCodexServer,
  using = muxes,
): Promise<void> {
  if (!threadId || !hosted()) return
  probing ??= find(config, threadId, env, using).finally(() => {
    probing = undefined
  })
  const found = await probing
  unplaced = !found
  if (found?.mux === "rex") {
    delete env.TMUX
    delete env.TMUX_PANE
    env.REX_BLOCK = found.block
  } else if (found) {
    delete env.REX_BLOCK
    env.TMUX = found.tmux
    env.TMUX_PANE = found.pane
  }
}

async function find(
  config: Config,
  threadId: string,
  env: NodeJS.ProcessEnv,
  using: Muxes,
): Promise<Found | undefined> {
  const profiles = allowedProfiles(config, env).filter((p) => p.kind === "codex")
  const keys = profiles.map((p) => threadKey(profileKey(p), threadId))
  // Where the thread shows: its pane, or every pane that shares its title
  const shownIn = async (placed: Placed) => {
    const { paneByThread, sharedTitle } = await placed(profiles)
    const at = keys.map((k) => paneByThread.get(k)).find((p) => p !== undefined)
    return at ? [at] : keys.flatMap((k) => sharedTitle?.get(k) ?? [])
  }
  let tabs: string[], panes: string[]
  try {
    ;[tabs, panes] = await Promise.all([shownIn(using.rex), shownIn(using.tmux)])
  } catch {
    // The one we couldn't search may hold the caller
    return undefined
  }
  // Titles place a daemon's threads, so a title shown in both can't tell them apart
  if (tabs.length && panes.length) return undefined
  if (tabs.length) {
    // Another host's tab can't be this machine's caller
    const tab = tabs.find((t) => !t.includes("//"))
    return tab ? { mux: "rex", block: tab.slice(tab.lastIndexOf("/") + 1) } : undefined
  }
  const tmuxEnv = panes[0] && (await using.tmuxEnv(panes[0]))
  return tmuxEnv ? { mux: "tmux", pane: panes[0]!, tmux: tmuxEnv } : undefined
}
