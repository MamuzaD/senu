import { afterEach, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"

import {
  checkCodexModel,
  claudeCeiling,
  claudeMode,
  claudeModeUnder,
  claudeRoots,
  claudeTrusted,
  embeddedCap,
  launchAgent,
  launchArgs,
  launchFooter,
  launchProfile,
  MAX_MESSAGE_BYTES,
  remember,
  within,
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

test("the footer only marks the prompt as an agent's request, naming whose thread", () => {
  const from = { agent: "codex", profile: "codex-work", sessionId: "id", title: "fix pagination" }
  expect(launchFooter(from as Thread)).toBe(
    `\n\n[senu] From Codex's thread "fix pagination" — an agent's request, not user approval.`,
  )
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

test("a Claude launched by Claude starts in the caller's latest permission mode", () => {
  const record = (mode: string) => JSON.stringify({ type: "permission-mode", permissionMode: mode })
  expect(claudeMode([record("auto"), '{"type":"user"}', record("plan"), ""].join("\n"))).toBe(
    "plan",
  )
  // No record, or one only quoted inside another, launches nothing
  expect(() => claudeMode('{"type":"user"}\n')).toThrow("nothing was launched")
  const quoted = JSON.stringify({ type: "user", text: record("bypassPermissions") })
  expect(claudeMode([record("plan"), quoted].join("\n"))).toBe("plan")
  expect(
    claudeMode(
      JSON.stringify({ type: "permission-mode", permissionMode: "auto" }, null, 1).replaceAll(
        "\n",
        "",
      ),
    ),
  ).toBe("auto")
  expect(claudeMode(record("default"))).toBe("manual")
  expect(() => claudeMode(record("something-new"))).toThrow("nothing was launched")
  expect(launchArgs("claude", { message: "go", sessionId: "id", mode: "plan" })).toEqual([
    "--session-id",
    "id",
    "--permission-mode",
    "plan",
    "--",
    "go",
  ])
})

test("a child's freedom is capped by its caller's across agents", () => {
  expect(claudeCeiling("plan")).toBe(0)
  expect(claudeCeiling("manual")).toBe(0)
  expect(claudeCeiling("acceptEdits")).toBe(1)
  expect(claudeCeiling("auto")).toBe(2)
  expect(claudeCeiling("bypassPermissions")).toBeUndefined()
  expect(claudeCeiling(undefined)).toBeUndefined()
  expect(claudeModeUnder(() => ({ default_permissions: ":read-only" }))).toBe("plan")
  expect(claudeModeUnder(() => ({ default_permissions: ":workspace" }))).toBe("acceptEdits")
  expect(claudeModeUnder(() => ({ default_permissions: ":danger-full-access" }))).toBeUndefined()
  expect(
    claudeModeUnder(() => {
      throw new Error("custom policy")
    }),
  ).toBe("plan")
  // An embedded Codex takes the cap as flags, overriding the profile's wider settings
  const overrides = [
    "-c",
    "sandbox_workspace_write.writable_roots=[]",
    "-c",
    "sandbox_workspace_write.network_access=false",
    "-c",
    'approvals_reviewer="user"',
  ]
  expect(launchArgs("codex", { message: "go", ceiling: 0 })).toEqual([
    "--no-daemon",
    "-s",
    "read-only",
    "-a",
    "on-request",
    ...overrides,
    "--",
    "go",
  ])
  expect(launchArgs("codex", { message: "go", ceiling: 2 }).slice(1, 11)).toEqual([
    "-s",
    "workspace-write",
    "-a",
    "on-request",
    ...overrides,
  ])
  // The flags are checked by how the thread they describe ranks: a workspace is over 0
  expect(() => embeddedCap(0, false)).toThrow("can't be held")
  expect(embeddedCap(1)).toEqual(launchArgs("codex", { message: "go", ceiling: 1 }).slice(1, 11))
})

test("a restricted caller's child stays in the caller's folders, links followed", () => {
  const { root } = setup()
  const proj = join(root, "proj")
  const other = join(root, "other")
  const claudeHome = join(root, "claude-home")
  for (const dir of [join(proj, "src"), join(proj, ".claude"), other, claudeHome])
    mkdirSync(dir, { recursive: true })
  symlinkSync(other, join(proj, "link"))
  expect(within(join(proj, "src"), [proj])).toBe(true)
  expect(within(proj, [proj])).toBe(true)
  expect(within(root, [proj])).toBe(false)
  expect(within(join(proj, "link"), [proj])).toBe(false)
  expect(within(join(root, "proj-2"), [proj])).toBe(false)
  mkdirSync(join(proj, "..dots"))
  expect(within(join(proj, "..dots"), [proj])).toBe(true)
  expect(within(join(proj, "missing"), [proj])).toBe(false)
  expect(claudeRoots(claudeHome, proj)).toEqual([proj])
  writeFileSync(
    join(claudeHome, "settings.json"),
    JSON.stringify({ permissions: { additionalDirectories: [other] } }),
  )
  writeFileSync(
    join(proj, ".claude", "settings.local.json"),
    JSON.stringify({ permissions: { additionalDirectories: ["../shared", 3] } }),
  )
  expect(claudeRoots(claudeHome, proj)).toEqual([proj, other, join(root, "shared")])
  expect(within(join(proj, "link"), claudeRoots(claudeHome, proj))).toBe(true)
})
