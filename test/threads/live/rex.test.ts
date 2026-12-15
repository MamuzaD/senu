import { describe, expect, test } from "bun:test"

import {
  blockAgent,
  floating,
  onWindowsRex,
  cwdIn,
  paneId,
  procsByBlock,
  rexRow,
  rexCreated,
  rexRunArgs,
  terminalsIn,
  type RexAgent,
} from "~/threads/live/rex.ts"

const shell = "com.superlogical.terminal.shell"

const view = {
  session_id: "session:a",
  label: "work",
  windows: [
    {
      window_id: "window:1",
      focused_block_id: "block:2",
      layers: [{ kind: "tiled", blocks: [{ block_id: "block:1", flavor: shell }] }],
    },
    {
      window_id: "window:2",
      focused_block_id: "block:2",
      layers: [
        { kind: "tiled", blocks: [{ block_id: "block:2", flavor: shell }] },
        { kind: "floating", blocks: [{ block_id: "block:3", flavor: shell }] },
        { kind: "tiled", blocks: [{ block_id: "block:4", flavor: "com.example.web" }] },
      ],
    },
  ],
}

const agent = (over: Partial<RexAgent> = {}): RexAgent => ({
  id: "session:a/block:1",
  host: null,
  pid: 10,
  agent: "codex",
  session: "work",
  windowId: "window:1",
  windowIndex: 1,
  active: true,
  cwd: "/code/senu",
  title: "",
  record: null,
  ...over,
})

describe("terminalsIn", () => {
  test("accepts empty sessions, windows, and layers from the API", () => {
    expect(terminalsIn({ session_id: "s", windows: null })).toEqual([])
    expect(terminalsIn({ session_id: "s" })).toEqual([])
    const empty = { window_id: "w", layers: null }
    expect(terminalsIn({ session_id: "s", windows: [empty] })).toEqual([])
    expect(
      terminalsIn({
        session_id: "s",
        windows: [{ ...empty, layers: [{ kind: "tiled", blocks: null }] }],
      }),
    ).toEqual([])
  })

  test("skips blocks with no flavor instead of failing the whole collection", () => {
    expect(
      terminalsIn({
        session_id: "s",
        windows: [{ window_id: "w", layers: [{ kind: "tiled", blocks: [{ block_id: "b" }] }] }],
      }),
    ).toEqual([])
  })

  test("lists terminals in every layer, numbering tabs from 1", () => {
    const found = terminalsIn(view)
    expect(found.map((t) => t.blockId)).toEqual(["block:1", "block:2", "block:3"])
    expect(found.map((t) => t.windowIndex)).toEqual([1, 2, 2])
    expect(found[1]).toMatchObject({ id: "session:a/block:2", session: "work", active: true })
    expect(found[0]!.active).toBe(false)
  })

  test("names another server's sessions and panes after it", () => {
    const found = terminalsIn(view, "glamdring")
    expect(found[1]).toMatchObject({
      host: "glamdring",
      id: "glamdring//session:a/block:2",
      session: "work",
    })
  })
})

describe("floating", () => {
  test("accepts empty sessions and layers", () => {
    expect(floating({ session_id: "s", windows: null }, "b")).toBe(false)
    expect(floating({ session_id: "s", windows: [{ window_id: "w", layers: null }] }, "b")).toBe(
      false,
    )
    expect(
      floating(
        {
          session_id: "s",
          windows: [{ window_id: "w", layers: [{ kind: "floating", blocks: null }] }],
        },
        "b",
      ),
    ).toBe(false)
  })

  test("is true only for a block in a floating layer", () => {
    expect(floating(view, "block:3")).toBe(true)
    expect(floating(view, "block:2")).toBe(false)
  })
})

describe("rexRow", () => {
  test("takes the state, time, and label from the record", () => {
    const row = rexRow(
      agent({
        record: { state: "blocked", msg: "answer: stop?", updated_at: "2026-11-01T21:00:00Z" },
      }),
    )
    expect(row).toMatchObject({
      state: "blocked",
      label: "answer: stop?",
      activity: Date.parse("2026-11-01T21:00:00Z") / 1000,
      source: "watch",
      paneId: "session:a/block:1",
    })
  })

  test("keeps errors distinct from completed work", () => {
    expect(rexRow(agent({ record: { state: "error" } })).state).toBe("error")
  })

  test("is idle and active now with no record", () => {
    const before = Date.now() / 1000
    const row = rexRow(agent())
    expect(row.state).toBe("idle")
    expect(row.activity).toBeGreaterThanOrEqual(before)
  })

  test("falls back to the title's task, then the directory", () => {
    expect(rexRow(agent({ title: "Fix login | senu" })).label).toBe("Fix login")
    expect(rexRow(agent({ title: "senu" })).label).toBe("senu")
  })
})

test("a rex run reply that isn't the created tab reads as unknown, not as an error", () => {
  expect(rexCreated('{"window_id":"w1","block_ids":["b1"]}')).toEqual({
    window_id: "w1",
    block_ids: ["b1"],
  })
  expect(rexCreated("warning: update available\n{}")).toBeUndefined()
  expect(rexCreated('{"window_id":"w1"}')).toBeUndefined()
  expect(rexCreated("")).toBeUndefined()
})

describe("rexRunArgs", () => {
  test("passes env through env, which rex run has no flag for", () => {
    const launch = { argv: ["codex", "resume", "t"], cwd: "/c", env: { CODEX_HOME: "/h" } }
    expect(rexRunArgs(launch, "session:a", [], {})).toEqual([
      "run",
      "--json",
      "--interactive",
      "-s",
      "session:a",
      "-c",
      "/c",
      "--",
      "env",
      "CODEX_HOME=/h",
      "codex",
      "resume",
      "t",
    ])
  })

  test("starts the agent in this WSL distro when Rex runs on Windows", () => {
    const launch = {
      argv: ["claude"],
      cwd: "/home/d/p",
      env: { CLAUDE_CONFIG_DIR: "/h" },
    }
    const env = {
      WSL_DISTRO_NAME: "Ubuntu",
      REX_BLOCK: "block:1",
      SHELL: "/usr/bin/zsh",
    }
    expect(rexRunArgs(launch, "s", ["--focus=false"], env, "d")).toEqual([
      "run",
      "--json",
      "-s",
      "s",
      "--focus=false",
      "--",
      "wsl.exe",
      "-d",
      "Ubuntu",
      "-u",
      "d",
      "--cd",
      "/home/d/p",
      "--exec",
      "/usr/bin/zsh",
      "-lic",
      'cd -- "$1" || exit; shift; exec "$@"',
      "senu",
      "/home/d/p",
      "env",
      "CLAUDE_CONFIG_DIR=/h",
      "claude",
    ])
    expect(() => rexRunArgs(launch, "s", [], env, "")).toThrow("Linux user")
    for (const sh of ["/usr/bin/fish", "/usr/bin/nu"])
      expect(rexRunArgs(launch, "s", [], { ...env, SHELL: sh })).toContain("/bin/bash")
  })

  test("the WSL launch script returns to the folder and passes args unchanged", () => {
    const args = rexRunArgs(
      { argv: ["printf", "%s|", "a b", "$HOME"], cwd: "/", env: {} },
      "s",
      [],
      {
        WSL_DISTRO_NAME: "Ubuntu",
        REX_BLOCK: "block:1",
        SHELL: "/bin/sh",
      },
    )
    const script = args.slice(args.indexOf("--exec") + 1)
    // sh rather than -lic, so the test doesn't read this machine's startup files
    const run = Bun.spawnSync(["/bin/sh", "-c", script[2]!, ...script.slice(3)], { cwd: "/tmp" })
    expect(run.stdout.toString()).toBe("a b|$HOME|")
    const away = Bun.spawnSync(["/bin/sh", "-c", script[2]!, "senu", "/missing", "true"])
    expect(away.exitCode).not.toBe(0)
  })

  test("leaves a launch with no env alone", () => {
    const args = rexRunArgs({ argv: ["claude"], cwd: "/c", env: {} }, "s", [], {})
    expect(args.slice(-2)).toEqual(["--", "claude"])
  })
})

test("paneId carries the session, and the server when it's another one", () => {
  expect(paneId("session:a", "block:1")).toBe("session:a/block:1")
  expect(paneId("session:a", "block:1", "daniel@sr8")).toBe("daniel@sr8//session:a/block:1")
})

describe("Rex on Windows", () => {
  test("is a WSL shell with REX_BLOCK but no Linux Rex or tmux", () => {
    const wsl = { WSL_DISTRO_NAME: "Ubuntu", REX_BLOCK: "block:1" }
    expect(onWindowsRex(wsl)).toBe(true)
    expect(onWindowsRex({ ...wsl, REX_BIN_DIR: "/usr/bin" })).toBe(false)
    expect(onWindowsRex({ ...wsl, TMUX: "/tmp/t" })).toBe(false)
    expect(onWindowsRex({ REX_BLOCK: "block:1" })).toBe(false)
  })

  test("includes a Codex daemon's helper in WSL, which has no REX_BLOCK of its own", () => {
    const wsl = { WSL_DISTRO_NAME: "Ubuntu" }
    expect(onWindowsRex(wsl, () => true)).toBe(true)
    expect(onWindowsRex(wsl, () => false)).toBe(false)
    // The daemon may have started in tmux, and its helper still looks for Windows Rex
    expect(onWindowsRex({ ...wsl, TMUX: "/tmp/t" }, () => true)).toBe(true)
    expect(onWindowsRex({ ...wsl, REX_BIN_DIR: "/usr/bin" }, () => true)).toBe(false)
  })

  test("puts a process that hides its environment, like Codex, in its parent's block", () => {
    const files: Record<string, string> = {
      "/proc/10/environ": "REX_BLOCK=block:a\0",
      "/proc/10/stat": "10 (zsh) S 1 10 10 34816 10 4194560",
      "/proc/16/stat": "16 (codex) S 10 16 10 34816 16 4194560",
      "/proc/17/stat": "17 (codex) S 16 16 10 34816 16 4194560",
      "/proc/20/environ": "REX_BLOCK=block:a\0TMUX=/tmp/tmux-1000/default,1,0\0",
      "/proc/20/stat": "20 (zsh) S 1 20",
      "/proc/21/stat": "21 (codex) S 20 21",
    }
    const read = (path: string) => {
      const f = files[path]
      if (f === undefined) throw new Error("EACCES")
      return f
    }
    const byBlock = procsByBlock(read, () => ["10", "16", "17", "20", "21"])
    expect(byBlock.get("block:a")?.map((p) => p.pid)).toEqual([10, 16, 17])
    expect([...byBlock.keys()]).toEqual(["block:a"])
  })

  test("takes the cwd of the nearest ancestor that shows one", () => {
    const procs = [
      { pid: 10, ppid: 1, comm: "zsh", foreground: false },
      { pid: 16, ppid: 10, comm: "codex", foreground: true },
    ]
    const link = (path: string) => {
      if (path === "/proc/10/cwd") return "/work"
      throw new Error("EACCES")
    }
    expect(cwdIn(16, procs, link)).toBe("/work")
    expect(cwdIn(99, procs, link)).toBe("")
  })

  test("groups processes by the REX_BLOCK they inherited, leaving out multiplexer panes", () => {
    const files: Record<string, string> = {
      "/proc/10/environ": "HOME=/h\0REX_BLOCK=block:a\0",
      "/proc/10/stat": "10 (zsh) S 1 10 10 34816 10 4194560",
      "/proc/11/environ": "REX_BLOCK=block:a\0",
      "/proc/11/stat": "11 (my (odd) name) T 10 11 10 34816 11 4194560",
      "/proc/12/environ": "HOME=/h\0",
      "/proc/12/stat": "12 (sshd) S 1 12",
      "/proc/14/environ": "REX_BLOCK=block:a\0TMUX=/tmp/tmux-1000/default,1,0\0",
      "/proc/14/stat": "14 (claude) S 1 14",
      "/proc/15/environ": "REX_BLOCK=block:a\0STY=99.pts-3.host\0",
      "/proc/15/stat": "15 (claude) S 1 15 15 34817 15 4194560",
    }
    const read = (path: string) => {
      const f = files[path]
      if (f === undefined) throw new Error("EACCES")
      return f
    }
    const byBlock = procsByBlock(read, () => ["10", "11", "12", "13", "14", "15"])
    expect([...byBlock]).toEqual([
      [
        "block:a",
        [
          { pid: 10, ppid: 1, comm: "zsh", foreground: true },
          { pid: 11, ppid: 10, comm: "my (odd) name", foreground: false },
        ],
      ],
    ])
  })

  test("takes the outermost agent in a block", () => {
    const fg = true
    const procs = [
      { pid: 5, ppid: 1, comm: "zsh", foreground: false },
      { pid: 9, ppid: 7, comm: "claude", foreground: fg },
      { pid: 7, ppid: 5, comm: "claude", foreground: fg },
      { pid: 8, ppid: 7, comm: "node", foreground: fg },
    ]
    expect(blockAgent(procs, () => [])).toEqual({ pid: 7, agent: "claude" })
    const zsh = { pid: 5, ppid: 1, comm: "zsh", foreground: fg }
    expect(blockAgent([zsh], () => [])).toBeNull()
  })

  test("takes only the foreground agent, not one suspended or detached", () => {
    const procs = [
      { pid: 7, ppid: 5, comm: "claude", foreground: false },
      { pid: 12, ppid: 5, comm: "codex", foreground: true },
    ]
    expect(blockAgent(procs, () => [])).toEqual({ pid: 12, agent: "codex" })
    // A detached app-server outlives its client and isn't the tab's agent
    expect(blockAgent([procs[0]!], () => [])).toBeNull()
    // senu's usage probe runs one in the foreground
    const probe = { pid: 3, ppid: 1, comm: "codex", foreground: true }
    expect(blockAgent([probe], () => ["codex", "app-server"])).toBeNull()
  })
})
