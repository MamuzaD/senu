import { listPanes, SEP, tmux } from "~/detect/panes.ts"

import type { Launch } from "../resume.ts"
import { runningThreads } from "../running.ts"
import { Collector, screenTail, type AgentRow } from "./collect.ts"
import { raiseGhosttyTab } from "./ghostty.ts"
import type { Mux } from "./mux.ts"

export interface Client {
  name: string
  session: string
  termname: string
}

async function clients(): Promise<Client[]> {
  const { out } = await tmux(
    "list-clients",
    "-F",
    ["#{client_name}", "#{session_name}", "#{client_termname}"].join(SEP),
  )
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name = "", session = "", termname = ""] = line.split(SEP)
      return { name, session, termname }
    })
}

async function currentClient(): Promise<string | null> {
  if (!process.env.TMUX) return null
  const { ok, out } = await tmux("display-message", "-p", "#{client_name}")
  return ok && out.trim() ? out.trim() : null
}

/**
 * How to get to an agent:
 * - `here`: its session is the one you're in, so just select the window.
 * - `raise`: its session is showing in another Ghostty tab, so raise that tab
 *   and point it at the window, rather than pulling the session into this tab.
 * - `switch`: switch this client to the session and window; also the fallback when raising fails.
 */
export type JumpPlan = "here" | "raise" | "switch"

export function planJump(
  row: Pick<AgentRow, "session">,
  all: Client[],
  current: string | null,
  opts: { raiseGhosttyTab: boolean; platform: string },
): JumpPlan {
  const mine = all.find((c) => c.name === current)
  if (mine && mine.session === row.session) return "here"
  if (!opts.raiseGhosttyTab || opts.platform !== "darwin") return "switch"
  const elsewhere = all.some(
    (c) => c.name !== current && c.session === row.session && /ghostty/i.test(c.termname),
  )
  return elsewhere ? "raise" : "switch"
}

/** Waits for the tmux/Ghostty navigation attempts and returns the chosen plan; tmux failures do not reject. */
async function jump(
  row: Pick<AgentRow, "session" | "windowId">,
  opts: { raiseGhosttyTab: boolean },
): Promise<JumpPlan> {
  const [all, current] = await Promise.all([clients(), currentClient()])
  let plan = planJump(row, all, current, { ...opts, platform: process.platform })
  if (plan === "raise" && !(await raiseGhosttyTab(row.session))) plan = "switch"

  const client = current ? ["-c", current] : []
  if (plan === "switch") {
    // Select first so switching clients does not briefly show the session's previous window.
    await tmux(
      "select-window",
      "-t",
      row.windowId,
      ";",
      "switch-client",
      ...client,
      "-t",
      row.windowId,
    )
  } else {
    await tmux("select-window", "-t", row.windowId)
  }
  return plan
}

/** Also what senu falls back to outside any multiplexer, where it can list a tmux server's agents. */
export const tmuxMux: Mux = {
  name: "tmux",
  collector: () => new Collector(),

  async seen(profiles) {
    // info needs an attached client, which a daemon-started helper never has
    if (!(await tmux("list-sessions")).ok)
      return { panes: [], rows: [], ...(await runningThreads(profiles, [])) }
    const panes = listPanes()
    const [{ rows }, running] = await Promise.all([
      new Collector().collect(),
      panes.then((ps) => runningThreads(profiles, ps)),
    ])
    return { panes: await panes, rows, ...running }
  },

  async jump(live, opts) {
    if (!process.env.TMUX) return `running in tmux session ${live.session}`
    await jump(live, opts)
    await tmux("select-pane", "-t", live.paneId)
    return null
  },

  kill: async (paneId) => (await tmux("kill-pane", "-t", paneId)).ok,

  // A popup is a throwaway, so the thread gets its own window, as it does when resume = "window";
  // tmux gives a popup TMUX but no TMUX_PANE
  resumesInWindow: async (mode) =>
    !!process.env.TMUX && (mode === "window" || !process.env.TMUX_PANE),

  async openWindow(launch) {
    const env = Object.entries(launch.env).flatMap(([k, v]) => ["-e", `${k}=${v}`])
    const { ok } = await tmux("new-window", "-c", launch.cwd, ...env, "--", ...launch.argv)
    return ok ? null : "tmux could not open a window"
  },

  async spawn(launch, near) {
    const { ok, out } = await tmux(...spawnArgs(near.session))
    const [paneId, location] = out.trim().split(SEP)
    if (!ok || !paneId || !location) return "tmux could not open a window"
    if ((await tmux(...respawnArgs(paneId, launch))).ok) return { paneId, location }
    await tmux("kill-pane", "-t", paneId)
    return "tmux could not start the agent"
  },

  // A dead pane's screen moves into its history
  screen: async (paneId) =>
    screenTail((await tmux("capture-pane", "-p", "-S", "-", "-t", paneId)).out),

  // A failed listing says nothing about the pane
  exited: async (paneId) => {
    const { ok, out } = await tmux("list-panes", "-a", "-F", `#{pane_id}${SEP}#{pane_dead}`)
    return ok && paneExited(out, paneId)
  },
}

/** Whether a pane in a `list-panes` listing of ids and dead flags is dead, or gone: a pane that
 * was closed took its agent with it. */
export function paneExited(listing: string, paneId: string): boolean {
  const row = listing.split("\n").find((line) => line.split(SEP)[0] === paneId)
  return !row || row.split(SEP)[1] === "1"
}

/** tmux ends a command at an argument ending in ";", unless it's escaped. */
export const literal = (arg: string) => (arg.endsWith(";") ? `${arg.slice(0, -1)}\\;` : arg)

/** A detached window at the end of `session` holding a placeholder, printing its pane and
 * location. */
export const spawnArgs = (session: string) => [
  "new-window",
  "-d",
  "-P",
  "-F",
  ["#{pane_id}", "#{session_name}:#{window_index}"].join(SEP),
  "-t",
  `${session}:`,
  "--",
  "cat",
]

/** Keeps the pane once its command exits, then starts it, so an agent that quits at once leaves
 * its screen behind. Setting the option after new-window could miss a fast exit. */
export function respawnArgs(paneId: string, launch: Launch): string[] {
  const env = Object.entries(launch.env).flatMap(([k, v]) => ["-e", literal(`${k}=${v}`)])
  return [
    "set-option",
    "-p",
    "-t",
    paneId,
    "remain-on-exit",
    "on",
    ";",
    "respawn-pane",
    "-k",
    "-t",
    paneId,
    "-c",
    literal(launch.cwd),
    ...env,
    "--",
    ...launch.argv.map(literal),
  ]
}
