import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ending, resultText, stuck, stuckText, turnEnded } from "~/mcp/children.ts"

test("a child has stopped once its pane exits or its finished turn stays quiet", () => {
  expect(ending(true, false, 0)).toBe("exited")
  expect(ending(false, true, 0)).toBeUndefined()
  expect(ending(false, true, 1)).toBe("idle")
  expect(ending(false, false, 5)).toBeUndefined()
})

const lines = (...records: unknown[]) => records.map((r) => JSON.stringify(r)).join("\n") + "\n"

test("a Codex turn is over at task_complete, not at a message between tools", () => {
  const started = { type: "event_msg", payload: { type: "task_started" } }
  const complete = { type: "event_msg", payload: { type: "task_complete" } }
  const message = { type: "response_item", payload: { type: "message", role: "assistant" } }
  expect(turnEnded("codex", lines(started, message))).toBe(false)
  expect(turnEnded("codex", lines(started, message, complete))).toBe(true)
  expect(turnEnded("codex", lines(complete, started, message))).toBe(false)
  expect(turnEnded("codex", lines(message))).toBe(false)
  // The tail can start mid-record
  expect(turnEnded("codex", '"cut": 1}\n' + lines(complete))).toBe(true)
})

test("a Claude turn is over at turn_duration or end_turn, until the next user record", () => {
  const user = { type: "user", message: { role: "user" } }
  const tool = { type: "assistant", message: { stop_reason: "tool_use" } }
  const done = { type: "assistant", message: { stop_reason: "end_turn" } }
  const duration = { type: "system", subtype: "turn_duration" }
  const noise = { type: "last-prompt" }
  expect(turnEnded("claude", lines(user, tool))).toBe(false)
  expect(turnEnded("claude", lines(user, tool, user))).toBe(false)
  expect(turnEnded("claude", lines(user, done, noise))).toBe(true)
  expect(turnEnded("claude", lines(user, tool, duration, noise))).toBe(true)
  expect(turnEnded("claude", lines(done, duration, user))).toBe(false)
  expect(turnEnded("claude", "")).toBe(false)
})

test("a Claude turn that left background work running isn't over until it reports back", () => {
  const at = "2026-11-17T03:57:35.000Z"
  const now = Date.parse(at)
  const started = { type: "user", toolUseResult: { backgroundTaskId: "b1" } }
  const agent = { type: "user", toolUseResult: { status: "async_launched", agentId: "a1" } }
  const done = { type: "assistant", message: { stop_reason: "end_turn" } }
  const duration = { type: "system", subtype: "turn_duration", timestamp: at }
  const notice = (id: string) => ({
    type: "queue-operation",
    content: `<task-notification>\n<task-id>${id}</task-id>`,
  })
  expect(turnEnded("claude", lines(started, done, duration), now + 5000)).toBe(false)
  expect(turnEnded("claude", lines(agent, done, duration), now + 5000)).toBe(false)
  expect(turnEnded("claude", lines(started, agent, done, duration, notice("b1")), now)).toBe(false)
  const both = lines(started, agent, notice("b1"), notice("a1"), done, duration)
  expect(turnEnded("claude", both, now)).toBe(true)
  // A dev server left running must not silence the report for good
  expect(turnEnded("claude", lines(started, done, duration), now + 11 * 60_000)).toBe(true)
})

test("the report carries the last message, cut with a pointer to the rest", () => {
  expect(resultText("idle", "s1", "all done")).toEndWith("Its last message:\n\nall done")
  expect(resultText("idle", "s1", "all done")).toContain("still open")
  expect(resultText("exited", "s1", undefined)).toContain("exited without sending its result")
  expect(resultText("exited", "s1", undefined)).toContain("read_thread s1")
  const long = resultText("idle", "s1", "x".repeat(9000))
  expect(long).toContain("x".repeat(8000) + "\n\n[cut here; read_thread s1 has the rest]")
  expect(long).not.toContain("x".repeat(8001))
})

test("a child is called stuck only after it stayed blocked", () => {
  expect(stuck("blocked", 4)).toBe(false)
  expect(stuck("blocked", 5)).toBe(true)
  expect(stuck("working", 9)).toBe(false)
  expect(stuck(undefined, 9)).toBe(false)
  expect(stuckText("senu:3")).toContain("in senu:3")
  expect(stuckText("senu:3")).toContain("can't approve")
})

test("a sweep keeps watching a launch whose child isn't known yet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "senu-children-"))
  try {
    const proc = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { MessageStore } from ${JSON.stringify(join(import.meta.dir, "../../src/mcp/store.ts"))}
         import { sweep } from ${JSON.stringify(join(import.meta.dir, "../../src/mcp/children.ts"))}
         const from = { agent: "claude", profile: "claude-default", sessionId: "parent" }
         const launch = (state, child = null) => ({
           launch_id: crypto.randomUUID(), request_key: null, parent: "claude-default:parent", child,
           agent: "codex", profile: "codex-default", cwd: "/", mux: "tmux", pane_id: "%1",
           location: "s:1", message_id: null, state,
         })
         const config = { profiles: [] }
         const store = new MessageStore()
         const out = [await sweep(config, from, new Map())]
         store.recordLaunch(launch("exited"))
         out.push(await sweep(config, from, new Map()))
         store.recordLaunch(launch("open"))
         out.push(await sweep(config, from, new Map()))
         store.close()
         console.log(JSON.stringify(out))`,
      ],
      { env: { ...process.env, XDG_STATE_HOME: dir, TMUX: "" }, stdout: "pipe", stderr: "pipe" },
    )
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect(err).toBe("")
    // Nothing launched, then only a launch that exited unseen, then one still starting
    expect(JSON.parse(out)).toEqual([false, false, true])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
