import type { Profile, ThreadsConfig } from "~/config.ts"
import type { Pane } from "~/detect/panes.ts"
import { hasTmuxSocket } from "~/detect/panes.ts"

import type { Live } from "../entries.ts"
import type { Launch } from "../resume.ts"
import type { Running } from "../running.ts"
import type { Collected, PaneRow } from "./collect.ts"
import { inRex, rexBin, rexMux } from "./rex.ts"
import { tmuxMux } from "./tmux.ts"

/** What a multiplexer can see right now. */
export interface Seen extends Running {
  panes: Pick<Pane, "id" | "windowId" | "windowIndex" | "paneIndex" | "session" | "cwd">[]
  rows: PaneRow[]
}

/** What senu needs from a multiplexer. Actions resolve to why they failed, or null. */
export interface Mux {
  name: "tmux" | "rex"
  /** Keeps what it learns between polls, so the picker holds one. */
  collector(): { collect(): Promise<Collected> }
  seen(profiles: Profile[]): Promise<Seen>
  jump(
    live: Live,
    opts: Pick<ThreadsConfig, "raiseGhosttyTab"> & { rexClientId?: string | undefined },
  ): Promise<string | null>
  kill(paneId: string): Promise<boolean>
  /** Whether a resumed thread gets its own window rather than this terminal. */
  resumesInWindow(mode: ThreadsConfig["resume"]): Promise<boolean>
  openWindow(launch: Launch): Promise<string | null>
  /** Opens `launch` in a background window of `near`'s session. */
  spawn(launch: Launch, near: Live): Promise<Spawned | string>
  /** The pane's last screen lines, or "" when they can't be read. */
  screen(paneId: string): Promise<string>
  /** Whether a spawned pane's command has exited, or the pane is gone; false when that can't be
   * told. */
  exited(paneId: string): Promise<boolean>
}

export interface Spawned {
  /** Empty when the window opened but the multiplexer didn't say which it is */
  paneId: string
  location: string
}

const answers = (argv: string[]) => {
  try {
    return Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore", timeout: 3000 }).exitCode === 0
  } catch {
    return false
  }
}

let outside: Mux | undefined
/** A process outside every terminal, like an MCP server Codex's shared daemon starts, inherits
 * neither TMUX nor REX_BLOCK, so it goes by which multiplexer is running. */
const running = () =>
  (outside ??=
    !answers(["tmux", "list-sessions"]) && answers([rexBin(), "--autostart=false", "whoami"])
      ? rexMux
      : tmuxMux)

export const mux = (): Mux => {
  if (hasTmuxSocket() || process.env.TMUX) return tmuxMux
  return inRex() ? rexMux : running()
}
