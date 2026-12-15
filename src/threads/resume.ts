import { existsSync, statSync } from "node:fs"
import { dirname, join } from "node:path"

import { antigravityLaunch } from "~/antigravity.ts"
import { opencodeHome, type ThreadsConfig } from "~/config.ts"
import { home } from "~/paths.ts"
import { mux } from "~/threads/live/mux.ts"

import type { Thread } from "./thread.ts"

export interface Launch {
  argv: string[]
  cwd: string
  env: Record<string, string>
}

// Always set CODEX_HOME so an exported one can't win. Setting CLAUDE_CONFIG_DIR, even to ~/.claude,
// switches Claude's login, so ~/.claude threads unset an exported one instead.
export function inProfile(
  p: { agent: "claude" | "codex"; home: string; cwd: string },
  args: string[],
): Launch {
  if (p.agent === "codex")
    return { argv: ["codex", ...args], cwd: p.cwd, env: { CODEX_HOME: p.home } }
  const claude = ["claude", ...args]
  return p.home === join(home, ".claude")
    ? { argv: ["env", "-u", "CLAUDE_CONFIG_DIR", ...claude], cwd: p.cwd, env: {} }
    : { argv: claude, cwd: p.cwd, env: { CLAUDE_CONFIG_DIR: p.home } }
}

export function resumeCwd(t: Pick<Thread, "agent" | "cwd">): string {
  if (t.agent !== "antigravity") return t.cwd
  if (t.cwd) {
    try {
      if (statSync(t.cwd).isDirectory()) return t.cwd
    } catch {}
  }
  return home
}

export function launchFor(t: Pick<Thread, "agent" | "sessionId" | "cwd" | "home">): Launch {
  // OpenCode's shared background service reads its own data directory and ignores the client's
  // XDG_DATA_HOME, so another profile's session needs a private server.
  if (t.agent === "opencode") {
    const standalone = t.home === opencodeHome() ? [] : ["--standalone"]
    return {
      argv: ["opencode", ...standalone, "--session", t.sessionId],
      cwd: t.cwd,
      env: { XDG_DATA_HOME: dirname(t.home) },
    }
  }
  if (t.agent === "antigravity") {
    const { args, env, unset } = antigravityLaunch(t.home)
    // `env -u`, like Claude's, so a new window drops them too, not only a run in this terminal.
    const agy = ["agy", ...args, "--resume", t.sessionId]
    return { argv: ["env", ...unset.flatMap((k) => ["-u", k]), ...agy], cwd: resumeCwd(t), env }
  }
  return inProfile(
    { ...t, agent: t.agent },
    t.agent === "codex" ? ["resume", t.sessionId] : ["--resume", t.sessionId],
  )
}

export class ResumeError extends Error {}

function runHere(launch: Launch): Promise<number> {
  return Bun.spawn(launch.argv, {
    cwd: launch.cwd,
    env: { ...process.env, ...launch.env },
    stdio: ["inherit", "inherit", "inherit"],
  }).exited
}

export async function resume(t: Thread, mode: ThreadsConfig["resume"]): Promise<number> {
  const launch = launchFor(t)
  if (!existsSync(launch.cwd)) throw new ResumeError(`${launch.cwd} no longer exists`)
  const host = mux()
  if (!(await host.resumesInWindow(mode))) return runHere(launch)
  const failed = await host.openWindow(launch)
  if (failed) throw new ResumeError(failed)
  return 0
}
