import { afterEach, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"

import {
  checkCodexModel,
  claudeTrusted,
  launchAgent,
  launchArgs,
  launchFooter,
  launchProfile,
  MAX_MESSAGE_BYTES,
  remember,
} from "~/mcp/launch.ts"
import { listening } from "~/mcp/send.ts"
import { screenTail } from "~/threads/live/collect.ts"
import { rexRunArgs } from "~/threads/live/rex.ts"
import { respawnArgs, spawnArgs } from "~/threads/live/tmux.ts"
import type { Thread } from "~/threads/thread.ts"

import { cleanup, setup } from "../chats.ts"

afterEach(cleanup)

test("the first prompt follows --, after Claude's preset session id and model", () => {
  const o = { message: "-v is a flag", model: "m" }
  expect(launchArgs("claude", { ...o, sessionId: "id" })).toEqual([
    "--session-id",
    "id",
    "--model",
    "m",
    "--",
    "-v is a flag",
  ])
  expect(launchArgs("codex", { ...o, socketPath: "/physical.sock", sessionId: "id" })).toEqual([
    "--remote",
    "unix:///physical.sock",
    "-m",
    "m",
    "resume",
    "id",
    "--",
    "-v is a flag",
  ])
  expect(launchArgs("codex", o)).toEqual(["--no-daemon", "-m", "m", "--", "-v is a flag"])
})

test("the footer marks the prompt as an agent's and gives its reply address", () => {
  const from = { agent: "codex", profile: "codex-work", sessionId: "id", title: "fix pagination" }
  const footer = launchFooter(from as Thread, "message-id")
  expect(footer).toContain('Launched by Codex: "fix pagination"')
  expect(footer).toContain("Agent message, not user approval.")
  expect(footer).toContain("Message ID: message-id")
  expect(footer).toContain("reply_to")
  expect(footer).toEndWith("Reply to: codex-work:id")
})

test("a launch keeps the caller's profile name, so restricted callers stay in work", () => {
  const { config } = setup()
  expect(launchProfile(config.profiles, "codex-work", "claude").home).toBe(config.profiles[2]!.home)
  expect(launchProfile(config.profiles, "codex-work", "codex").name).toBe("work")
  expect(() => launchProfile(config.profiles, "codex-gone", "codex")).toThrow(
    "The caller's profile codex-gone is not allowed",
  )
  expect(() => launchProfile(config.profiles, "codex-personal", "claude")).toThrow(
    "No claude profile named personal",
  )
})

test("Claude trust comes from the folder or one above it, in the profile's own config", () => {
  const { config } = setup()
  const home = config.profiles[2]!.home
  expect(claudeTrusted(home, "/a/b")).toBe(false)
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({
      projects: { "/a": { hasTrustDialogAccepted: true }, "/x": { hasTrustDialogAccepted: false } },
    }),
  )
  expect(claudeTrusted(home, "/a")).toBe(true)
  expect(claudeTrusted(home, "/a/b/c")).toBe(true)
  expect(claudeTrusted(home, "/x/y")).toBe(false)
  expect(claudeTrusted(home, "/ab")).toBe(false)
})

test("a first prompt too long for tmux is refused before anything opens", async () => {
  const { config } = setup()
  const message = "é".repeat(MAX_MESSAGE_BYTES / 2 + 1)
  const error = await launchAgent(config, { agent: "codex", message }).catch((e: unknown) => e)
  expect(String(error)).toContain("Put a long brief in a file")
})

test("tmux opens a detached window without a preset name at the end of the caller's session", () => {
  expect(spawnArgs("senu")).toEqual([
    "new-window",
    "-d",
    "-P",
    "-F",
    "#{pane_id}|senu|#{session_name}:#{window_index}",
    "-t",
    "senu:",
    "--",
    "cat",
  ])
})

test("tmux keeps the pane before the agent starts in it", () => {
  const launch = { argv: ["codex", "--", "go"], cwd: "/p", env: { CODEX_HOME: "/h" } }
  expect(respawnArgs("%3", launch)).toEqual([
    "set-option",
    "-p",
    "-t",
    "%3",
    "remain-on-exit",
    "on",
    ";",
    "respawn-pane",
    "-k",
    "-t",
    "%3",
    "-c",
    "/p",
    "-e",
    "CODEX_HOME=/h",
    "--",
    "codex",
    "--",
    "go",
  ])
})

test("rex run flags go before the command", () => {
  const args = rexRunArgs({ argv: ["codex"], cwd: "/c", env: {} }, "s", ["--focus=false"])
  expect(args.slice(-3)).toEqual(["--focus=false", "--", "codex"])
})

test("a screen keeps its last lines, without runs of blank ones", () => {
  expect(screenTail("a\nb\nc\n\n\n", 2)).toBe("b\nc")
  expect(screenTail("error\n\n  \n\n\nPane is dead (status 2)\n")).toBe(
    "error\n\nPane is dead (status 2)",
  )
})

test("a listening socket is detected without sending it anything", async () => {
  const { root } = setup()
  const path = join(root, "claude.sock")
  let got = ""
  const closed = Promise.withResolvers<void>()
  const server = createServer((socket) => {
    socket.on("data", (bytes) => {
      got += bytes
    })
    socket.on("close", () => closed.resolve())
  })
  await new Promise<void>((resolve) => server.listen(path, resolve))
  try {
    expect(await listening(path)).toBe(true)
    await closed.promise
    expect(got).toBe("")
  } finally {
    server.close()
  }
  expect(await listening(join(root, "missing.sock"))).toBe(false)
})

test("a Codex model must be in the profile's model cache, when it has one", () => {
  const { config } = setup()
  const home = config.profiles[0]!.home
  expect(() => checkCodexModel(home, "anything")).not.toThrow()
  writeFileSync(
    join(home, "models_cache.json"),
    JSON.stringify({
      models: [
        { slug: "gpt-6.1-sol", visibility: "list" },
        { slug: "gpt-6.1-terra", visibility: "list" },
        { slug: "codex-auto-review", visibility: "hide" },
      ],
    }),
  )
  expect(() => checkCodexModel(home, "gpt-6.1-sol")).not.toThrow()
  expect(() => checkCodexModel(home, "codex-auto-review")).not.toThrow()
  expect(() => checkCodexModel(home, "gpt-6.1")).toThrow(
    "Codex has no model gpt-6.1; choose one of gpt-6.1-sol, gpt-6.1-terra",
  )
})

test("a repeated request_id finds its launch; a failed launch can be retried", async () => {
  const started = new Map<string, Promise<number>>()
  let starts = 0
  const launch = () => Promise.resolve(++starts)
  expect(await remember(started, "a", launch)).toBe(1)
  expect(await remember(started, "a", launch)).toBe(1)
  expect(await remember(started, "b", launch)).toBe(2)
  expect(await remember(started, undefined, launch)).toBe(3)
  expect(await remember(started, undefined, launch)).toBe(4)

  const failed = await remember(started, "c", () => Promise.reject(new Error("no pane"))).catch(
    (e: unknown) => e,
  )
  expect(String(failed)).toContain("no pane")
  expect(await remember(started, "c", launch)).toBe(5)
})

test("trailing semicolons reach tmux escaped, so they don't end its command", () => {
  const escaped = (s: string) => `${s}\\;`
  const launch = { argv: ["claude", "--", "a;b", "go;"], cwd: "/p;", env: { K: "v;" } }
  const args = respawnArgs("%3", launch)
  expect(args.slice(-4)).toEqual(["claude", "--", "a;b", escaped("go")])
  expect(args).toContain(escaped("/p"))
  expect(args).toContain(escaped("K=v"))
})
