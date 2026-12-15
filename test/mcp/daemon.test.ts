import { describe, expect, test } from "bun:test"

import type { Config } from "~/config.ts"
import { adoptCallerTab, callerUnplaced, type Muxes } from "~/mcp/daemon.ts"
import { underCodexServer } from "~/threads/running.ts"

const config = {
  profiles: [{ kind: "codex", name: "default", home: "/codex" }],
} as unknown as Config
const placed =
  (paneByThread: [string, string][] = []) =>
  async () => ({
    paneByThread: new Map(paneByThread),
  })
const muxes = (rex: [string, string][] = [], tmux: [string, string][] = []): Muxes => ({
  rex: placed(rex),
  tmux: placed(tmux),
  tmuxEnv: async () => "/tmp/tmux-1000/default,7,3",
})
const env = (vars: Record<string, string>): Record<string, string | undefined> => ({ ...vars })
const daemon = () => true

describe("a Codex daemon's senu helper", () => {
  test("knows it's one by its parent", () => {
    expect(underCodexServer(5, () => ["codex", "app-server", "--listen", "unix://"])).toBe(true)
    expect(underCodexServer(5, () => ["codex", "--remote", "unix://"])).toBe(false)
    expect(underCodexServer(5, () => ["/opt/bin/codex", "app-server", "--managed-daemon"])).toBe(
      true,
    )
    expect(underCodexServer(5, () => ["node", "my-app-server.js", "app-server"])).toBe(false)
  })

  test("leaves a helper that isn't a daemon's alone", async () => {
    const e = env({ TMUX: "/tmp/t,1,0" })
    await adoptCallerTab(config, "t1", e, () => false, muxes([["codex-default:t1", "s/b"]]))
    expect(e).toEqual({ TMUX: "/tmp/t,1,0" })
  })

  test("acts from its caller's Rex tab", async () => {
    const e = env({ TMUX: "/tmp/t,1,0", TMUX_PANE: "%1" })
    await adoptCallerTab(
      config,
      "t1",
      e,
      daemon,
      muxes([["codex-default:t1", "session:1/block:b"]]),
    )
    expect(e).toEqual({ REX_BLOCK: "block:b" })
    expect(callerUnplaced()).toBe(false)
  })

  test("acts from its caller's tmux pane, even when Rex started the daemon", async () => {
    const e = env({ REX_BLOCK: "block:first" })
    await adoptCallerTab(config, "t1", e, daemon, muxes([], [["codex-default:t1", "%4"]]))
    expect(e).toEqual({ TMUX: "/tmp/tmux-1000/default,7,3", TMUX_PANE: "%4" })
    expect(callerUnplaced()).toBe(false)
  })

  test("is unplaced when no tab shows its thread, or another host's does", async () => {
    const e = env({ REX_BLOCK: "block:first" })
    await adoptCallerTab(config, "t1", e, daemon, muxes())
    expect(callerUnplaced()).toBe(true)
    await adoptCallerTab(config, "t1", e, daemon, muxes([["codex-default:t1", "mac//s/b"]]))
    expect(callerUnplaced()).toBe(true)
    expect(e).toEqual({ REX_BLOCK: "block:first" })
  })

  test("is unplaced when both a Rex tab and a tmux pane show its thread", async () => {
    const e = env({ TMUX: "/tmp/t,1,0" })
    const both = muxes([["codex-default:t1", "s/block:b"]], [["codex-default:t1", "%4"]])
    await adoptCallerTab(config, "t1", e, daemon, both)
    expect(callerUnplaced()).toBe(true)
    expect(e).toEqual({ TMUX: "/tmp/t,1,0" })
  })

  test("acts from one of several tabs showing its title, leaving the choice to launch", async () => {
    const e = env({ TMUX: "/tmp/t,1,0" })
    const shared = async () => ({
      paneByThread: new Map<string, string>(),
      sharedTitle: new Map([["codex-default:t1", ["s/block:a", "s/block:b"]]]),
    })
    await adoptCallerTab(config, "t1", e, daemon, { ...muxes(), rex: shared })
    expect(e).toEqual({ REX_BLOCK: "block:a" })
    expect(callerUnplaced()).toBe(false)
  })

  test("is unplaced when tabs share its title and a tmux pane shows it too", async () => {
    const e = env({ TMUX: "/tmp/t,1,0" })
    const shared = async () => ({
      paneByThread: new Map<string, string>(),
      sharedTitle: new Map([["codex-default:t1", ["s/block:a", "s/block:b"]]]),
    })
    const tmux = placed([["codex-default:t1", "%4"]])
    await adoptCallerTab(config, "t1", e, daemon, { ...muxes(), rex: shared, tmux })
    expect(callerUnplaced()).toBe(true)
    expect(e).toEqual({ TMUX: "/tmp/t,1,0" })
  })

  test("is unplaced when it can't search one of them", async () => {
    const e = env({ REX_BLOCK: "block:first" })
    const broken = async () => {
      throw new Error("rex timed out")
    }
    const tmux = placed([["codex-default:t1", "%4"]])
    await adoptCallerTab(config, "t1", e, daemon, { ...muxes(), rex: broken, tmux })
    expect(callerUnplaced()).toBe(true)
    expect(e).toEqual({ REX_BLOCK: "block:first" })
  })

  test("leaves the environment alone while it looks", async () => {
    const e = env({ TMUX: "/tmp/t,1,0", TMUX_PANE: "%1" })
    let during: Record<string, string | undefined> = {}
    const look = async () => {
      during = { ...e }
      return { paneByThread: new Map<string, string>() }
    }
    await adoptCallerTab(config, "t1", e, daemon, { ...muxes(), rex: look })
    expect(during).toEqual({ TMUX: "/tmp/t,1,0", TMUX_PANE: "%1" })
  })

  test("follows its thread to another tab", async () => {
    const e = env({ TMUX: "/tmp/t,1,0" })
    await adoptCallerTab(config, "t1", e, daemon, muxes([["codex-default:t1", "s/block:a"]]))
    expect(e).toEqual({ REX_BLOCK: "block:a" })
    await adoptCallerTab(config, "t1", e, daemon, muxes([["codex-default:t1", "s/block:b"]]))
    expect(e).toEqual({ REX_BLOCK: "block:b" })
  })
})
