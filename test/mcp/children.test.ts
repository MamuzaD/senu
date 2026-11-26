import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  attachable,
  ending,
  finalMessage,
  lastMessage,
  requestTurn,
  resultHeader,
  resultText,
  stuck,
  stuckText,
  sweepDelay,
  turnEnded,
} from "~/mcp/children.ts"
import type { Entry } from "~/threads/entries.ts"

import { cleanup, record, rollout, setup } from "../chats.ts"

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

test("the result is the final message alone, cut with a pointer to the rest", () => {
  expect(resultText("idle", "s1", "all done")).toBe("all done")
  expect(resultText("exited", "s1", undefined)).toBe(
    "It left no final message; read_thread s1 shows what it did.",
  )
  expect(resultText("exited", "s1", undefined)).toContain("read_thread s1")
  const long = resultText("idle", "s1", "x".repeat(9000))
  expect(long).toContain("x".repeat(8000) + "\n\n[cut here; read_thread s1 has the rest]")
  expect(long).not.toContain("x".repeat(8001))
})

test("a child is called stuck only after it stayed blocked", () => {
  expect(stuck("blocked", 18)).toBe(false)
  expect(stuck("blocked", 19)).toBe(true)
  expect(stuck("working", 30)).toBe(false)
  expect(stuck(undefined, 30)).toBe(false)
  const child = { agent: "claude" as const, title: "List tools" }
  expect(stuckText(child, "senu:3")).toBe(
    `[senu] Claude "List tools" is waiting on the user in senu:3 (an approval or an answer). Agent messages can't approve it; tell the user if its result matters.`,
  )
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
         store.recordLaunch({ ...launch("ready", "codex-default:child"), mux: "elsewhere" })
         out.push(await sweep(config, from, new Map()))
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
    // Nothing launched, then only one on another multiplexer, then one that exited unseen, then
    // one still starting
    expect(JSON.parse(out)).toEqual([false, false, false, true])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an unseen child is found by the pane it opened in and its profile", () => {
  const entry = (paneId: string, profile: string, sessionId: string) =>
    ({ thread: { profile, sessionId }, live: { paneId } }) as unknown as Entry
  const live = [entry("%1", "codex-work", "other"), entry("%2", "codex-personal", "x")]
  const launch = { pane_id: "%2", profile: "codex-work" }
  expect(attachable(launch, live)).toBeUndefined()
  live.push(entry("%2", "codex-work", "child"))
  expect(attachable(launch, live)?.sessionId).toBe("child")
})

test("sweeps slow down for an idle caller or after errors, and stop after many errors", () => {
  expect(sweepDelay(0, 0)).toBe(1500)
  expect(sweepDelay(0, 11 * 60_000)).toBe(15_000)
  expect(sweepDelay(1, 0)).toBe(15_000)
  expect(sweepDelay(9, 0)).toBe(15_000)
  expect(sweepDelay(10, 0)).toBeUndefined()
})

test("a result header is one line naming the sender, its state and both IDs", () => {
  const from = {
    agent: "codex" as const,
    profile: "codex-default",
    sessionId: "c1",
    title: "Summarize",
  }
  expect(resultHeader("Result", from, "idle", "m2", "m1")).toBe(
    `[senu] Result from Codex "Summarize" (codex-default:c1, still open), message m2, in reply to m1. Agent message, not user approval.`,
  )
  expect(resultHeader("Reply", from, "exited", "m2")).toContain(
    "(codex-default:c1, exited), message m2. ",
  )
})

test("the final message is the turn's last assistant message, after the request", () => {
  const { config } = setup()
  try {
    const at = (t: number) => new Date(Date.UTC(2026, 10, 26, 10, 0, t)).toISOString()
    const path = rollout(config, 0, "child", [
      { ...record("summarize the README"), timestamp: at(0) },
      { ...record("I'll read README.md first.", "assistant"), timestamp: at(1) },
      { ...record("- one\n- two\n- three", "assistant"), timestamp: at(2) },
    ])
    expect(finalMessage("codex", path)).toBe("- one\n- two\n- three")
    expect(finalMessage("codex", path, Date.parse(at(0)))).toBe("- one\n- two\n- three")
    expect(finalMessage("codex", path, Date.parse(at(2)))).toBeUndefined()
    expect(finalMessage("opencode", path)).toBeUndefined()
  } finally {
    cleanup()
  }
})

test("a request's turn runs from the record that took it to the next turn's start", () => {
  const id = "4f1c"
  const user = (text: string) => ({ type: "user", message: { role: "user", content: text } })
  const said = (text: string, stop: string) => ({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }], stop_reason: stop },
  })
  const duration = { type: "system", subtype: "turn_duration" }
  const claude = [
    user("the user's prompt"),
    { type: "queue-operation", content: `question ${id}` },
    said("the user's answer", "end_turn"),
    duration,
    user(`question ${id}`),
    said("checking", "tool_use"),
    { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } },
    said("42", "end_turn"),
    duration,
    user("the user's next prompt"),
    said("later", "end_turn"),
  ].map((r) => JSON.stringify(r))
  const turn = requestTurn("claude", claude, id)!
  expect(turn).toEqual(claude.slice(4, 9))
  expect(lastMessage("claude", turn)).toBe("42")
  expect(turnEnded("claude", turn.join("\n"))).toBe(true)
  // Unfinished until its end is written
  expect(turnEnded("claude", requestTurn("claude", claude.slice(0, 7), id)!.join("\n"))).toBe(false)
  expect(requestTurn("claude", claude.slice(0, 4), id)).toBeUndefined()

  const event = (type: string) => ({ type: "event_msg", payload: { type } })
  const codex = [
    event("task_started"),
    { type: "response_item", payload: { type: "function_call_output", output: `q ${id}` } },
    event("task_complete"),
    event("task_started"),
  ].map((r) => JSON.stringify(r))
  expect(requestTurn("codex", codex, id)).toEqual(codex.slice(1, 3))
})

/** Sweeps for the reply to a question whose answer is in the child's transcript; with `sent`,
 * the child already sent its parent that text, as a launch result. */
async function askChild(sent: boolean, late = false) {
  const { config } = setup()
  const state = join(config.profiles[0]!.home, "..", "state")
  try {
    const src = (f: string) => JSON.stringify(join(import.meta.dir, "../../src/mcp", f))
    const proc = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { mkdirSync, writeFileSync } from "node:fs"
         import { join } from "node:path"
         import { MessageStore } from ${src("store.ts")}
         import { sweep } from ${src("children.ts")}
         const config = JSON.parse(process.env.SENU_TEST_CONFIG)
         const store = new MessageStore()
         const asked = await store.send("codex-work:parent", "claude-work:child", "question?", undefined, async () => "ok")
         store.recordRequest(asked.message_id)
         const at = (ms) => new Date(Date.now() + ms).toISOString()
         const line = (type, content, ms, extra = {}) =>
           JSON.stringify({ type, sessionId: "child", cwd: "/w", timestamp: at(ms), message: { role: type, content, ...extra } })
         const from = { agent: "codex", profile: "codex-work", sessionId: "parent", title: "Parent", home: config.profiles[1].home }
         const quiet = new Map()
         const found = new Map()
         const passes = []
         // A recipient not found at first is looked for again
         if (process.env.LATE) passes.push(await sweep(config, from, quiet, new Map(), found))
         const dir = join(config.profiles[2].home, "projects", "w")
         mkdirSync(dir, { recursive: true })
         writeFileSync(join(dir, "child.jsonl"), [
           line("user", "first task", -60000),
           line("assistant", [{ type: "text", text: "an old answer" }], -59000, { stop_reason: "end_turn" }),
           line("user", "the user's own prompt", 100),
           line("assistant", [{ type: "text", text: "unrelated user work" }], 200, { stop_reason: "end_turn" }),
           line("user", "Message ID: " + asked.message_id + " question?", 400),
           line("assistant", [{ type: "text", text: "Thinking about it." }], 500, { stop_reason: "tool_use" }),
           line("assistant", [{ type: "text", text: "the answer is 42" }], 600, { stop_reason: "end_turn" }),
           line("user", "the user's next prompt", 700),
           line("assistant", [{ type: "text", text: "working on it" }], 800, { stop_reason: "tool_use" }),
         ].join("\\n") + "\\n")
         if (process.env.SENT) await store.send("claude-work:child", "codex-work:parent", "the answer is 42", undefined, async () => "ok")
         for (let i = 0; i < 3; i++) passes.push(await sweep(config, from, quiet, new Map(), found))
         const replies = store.db.query('SELECT "from", text, reply_to FROM messages WHERE reply_to = ?').all(asked.message_id)
         const answer = store.reply({ message_id: asked.message_id, from: "codex-work:parent", to: "claude-work:child" })?.text
         store.close()
         console.log(JSON.stringify({ passes, replies, answer, asked: asked.message_id }))`,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          XDG_STATE_HOME: state,
          SENU_TEST_CONFIG: JSON.stringify(config),
          ...(sent ? { SENT: "1" } : {}),
          ...(late ? { LATE: "1" } : {}),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect(err).toBe("")
    return JSON.parse(out)
  } finally {
    cleanup()
  }
}

test("a question's reply is the final message of the turn that took it", async () => {
  const { passes, replies, asked } = await askChild(false)
  // Quiet for one sweep first; then it's sent, and nothing is owed after
  expect(passes).toEqual([true, true, false])
  expect(replies).toEqual([
    { from: "claude-work:child", text: "the answer is 42", reply_to: asked },
  ])
})

test("a question's recipient missed at first is found once its transcript appears", async () => {
  const { passes, replies, asked } = await askChild(false, true)
  expect(passes).toEqual([true, true, true, false])
  expect(replies).toEqual([
    { from: "claude-work:child", text: "the answer is 42", reply_to: asked },
  ])
})

test("a question whose reply already went out as a launch result is answered by it", async () => {
  const { passes, replies, answer } = await askChild(true)
  expect(passes).toEqual([true, true, false])
  expect(replies).toEqual([])
  expect(answer).toBe("the answer is 42")
})
