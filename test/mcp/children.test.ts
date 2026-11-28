import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  attachable,
  ending,
  finalMessage,
  LAUNCH_MARK,
  launchAnswer,
  lastMessage,
  readTurn,
  requestTurn,
  sharedRequests,
  resultHeader,
  resultText,
  stuck,
  stuckText,
  sweepDelay,
  turnEnd,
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
  expect(turnEnd("codex", lines(started, message))).toBeUndefined()
  expect(turnEnd("codex", lines(started, message, complete))).toBe("complete")
  expect(turnEnd("codex", lines(complete, started, message))).toBeUndefined()
  expect(turnEnd("codex", lines(message))).toBeUndefined()
  // The tail can start mid-record
  expect(turnEnd("codex", '"cut": 1}\n' + lines(complete))).toBe("complete")
})

test("a Codex turn the user aborted, as by denying an approval, is over without a message", () => {
  const started = { type: "event_msg", payload: { type: "task_started" } }
  // As Codex 0.172 writes it when the user denies an escalation
  const aborted = { type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } }
  expect(turnEnd("codex", lines(started, aborted))).toBe("stopped")
  expect(turnEnd("codex", lines(started, aborted, started))).toBeUndefined()
})

test("a stopped turn is over only once it stays stopped, since the user may be steering it", () => {
  const at = "2026-11-17T03:57:35.000Z"
  const now = Date.parse(at)
  const soon = new Date(now + 60_000).toISOString()
  const started = { type: "event_msg", payload: { type: "task_started" } }
  const aborted = { ...started, timestamp: at, payload: { type: "turn_aborted" } }
  expect(turnEnd("codex", lines(started, aborted), now + 60_000)).toBeUndefined()
  expect(turnEnd("codex", lines(started, aborted), now + 5 * 60_000)).toBe("stopped")
  const user = { type: "user", message: { role: "user" } }
  const interrupt = {
    type: "user",
    timestamp: at,
    message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
  }
  expect(turnEnd("claude", lines(user, interrupt), now + 60_000)).toBeUndefined()
  expect(turnEnd("claude", lines(user, interrupt), now + 5 * 60_000)).toBe("stopped")
  // Nobody steers a session that exited, so its stop is over at once
  expect(turnEnd("codex", lines(started, aborted), now + 60_000, true)).toBe("stopped")
  expect(turnEnd("claude", lines(user, interrupt), now + 60_000, true)).toBe("stopped")

  // A prompt soon after the stop steers the request's turn, which ends with its answer
  const id = "5e1d0a7c"
  const said = (text: string) => ({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" },
  })
  const prompt = (text: string, timestamp: string) => ({
    type: "user",
    timestamp,
    message: { role: "user", content: text },
  })
  const claude = [
    prompt(`[senu] Question, message ${id}. Which port?`, at),
    interrupt,
    prompt("check the config instead", soon),
    said("8080"),
    prompt("something else", new Date(now + 10 * 60_000).toISOString()),
  ].map((r) => JSON.stringify(r))
  const turn = requestTurn("claude", claude, id)!
  expect(turn).toEqual(claude.slice(0, 4))
  expect(lastMessage("claude", turn)).toBe("8080")
  expect(turnEnd("claude", turn.join("\n"))).toBe("complete")
  // One much later is a new turn, so the stopped one has no answer
  const late = claude.with(
    2,
    JSON.stringify(prompt("later", new Date(now + 6 * 60_000).toISOString())),
  )
  expect(requestTurn("claude", late, id)).toEqual(late.slice(0, 2))

  const event = (type: string, timestamp: string, extra = {}) => ({
    type: "event_msg",
    timestamp,
    payload: { type, ...extra },
  })
  const codex = [
    event("task_started", at),
    { type: "response_item", payload: { type: "function_call_output", output: `q ${id}` } },
    event("turn_aborted", at),
    event("task_started", soon),
    event("task_complete", soon),
    event("task_started", new Date(now + 10 * 60_000).toISOString()),
  ].map((r) => JSON.stringify(r))
  expect(requestTurn("codex", codex, id)).toEqual(codex.slice(1, 5))
})

test("a Codex request turn that ended with an empty final answer is over without a message", () => {
  const started = { type: "event_msg", payload: { type: "task_started" } }
  const asked = {
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "[senu] Question, message m1. A note, no response needed" },
      ],
    },
  }
  // Trimmed from a live rollout
  const empty = {
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "" }],
      phase: "final_answer",
    },
  }
  const complete = {
    type: "event_msg",
    payload: { type: "task_complete", last_agent_message: null },
  }
  const turn = requestTurn("codex", lines(started, asked, empty, complete).split("\n"), "m1")!
  expect(turnEnd("codex", turn.join("\n"))).toBe("complete")
  expect(lastMessage("codex", turn)).toBeUndefined()
})

test("a turn whose final message is empty has none, whatever it said before", () => {
  const { config } = setup()
  try {
    const at = (t: number) => new Date(Date.UTC(2026, 10, 28, 22, 18, t)).toISOString()
    const message = (role: string, text: string, phase: string | null, t: number) => ({
      timestamp: at(t),
      type: "response_item",
      payload: {
        type: "message",
        role,
        content: [{ type: role === "user" ? "input_text" : "output_text", text }],
        phase,
      },
    })
    // Trimmed from a live rollout
    const codex = [
      { timestamp: at(47), type: "event_msg", payload: { type: "task_started" } },
      {
        timestamp: at(48),
        type: "response_item",
        payload: { type: "function_call_output", output: "[senu] Question, message 1c0c747d." },
      },
      message("assistant", "I’ll run `true` once as requested.", "commentary", 51),
      { timestamp: at(52), type: "response_item", payload: { type: "custom_tool_call" } },
      { timestamp: at(52), type: "response_item", payload: { type: "custom_tool_call_output" } },
      message("assistant", "", "final_answer", 53),
      {
        timestamp: at(53),
        type: "event_msg",
        payload: { type: "task_complete", last_agent_message: null },
      },
    ]
    const turn = requestTurn(
      "codex",
      codex.map((r) => JSON.stringify(r)),
      "1c0c747d",
    )!
    expect(lastMessage("codex", turn)).toBeUndefined()
    expect(resultText("idle", "s1", lastMessage("codex", turn))).toStartWith(
      "It left no final message",
    )
    const path = rollout(config, 0, "child", codex)
    expect(finalMessage("codex", path)).toBeUndefined()
    expect(finalMessage("codex", path, Date.parse(at(52)))).toBeUndefined()
    // Before the final message is written, the note is the last thing said
    expect(finalMessage("codex", rollout(config, 0, "early", codex.slice(0, 4)))).toBe(
      "I’ll run `true` once as requested.",
    )
  } finally {
    cleanup()
  }

  // Claude without the prompt to go on, its end_turn holding only thinking
  const said = (content: unknown[], stop: string) => ({
    type: "assistant",
    message: { role: "assistant", content, stop_reason: stop },
  })
  const claude = [
    { type: "user", message: { role: "user", content: "[senu] Question, message 0cbb8213." } },
    said([{ type: "text", text: "Running it." }], "tool_use"),
    said([{ type: "tool_use", name: "Bash", input: { command: "true" } }], "tool_use"),
    { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "" }] } },
    said([{ type: "thinking", thinking: "" }], "end_turn"),
    { type: "system", subtype: "turn_duration" },
  ].map((r) => JSON.stringify(r))
  const turn = requestTurn("claude", claude, "0cbb8213")!
  expect(turnEnd("claude", turn.join("\n"))).toBe("complete")
  expect(lastMessage("claude", turn)).toBeUndefined()
  // Claude writes a message's thinking and text as separate records
  expect(
    lastMessage("claude", [
      ...claude.slice(0, 5),
      JSON.stringify(said([{ type: "text", text: "Done." }], "end_turn")),
    ]),
  ).toBe("Done.")
})

test("a Claude turn is over at turn_duration or end_turn, until the next user record", () => {
  const user = { type: "user", message: { role: "user" } }
  const tool = { type: "assistant", message: { stop_reason: "tool_use" } }
  const done = { type: "assistant", message: { stop_reason: "end_turn" } }
  const duration = { type: "system", subtype: "turn_duration" }
  const noise = { type: "last-prompt" }
  expect(turnEnd("claude", lines(user, tool))).toBeUndefined()
  expect(turnEnd("claude", lines(user, tool, user))).toBeUndefined()
  expect(turnEnd("claude", lines(user, done, noise))).toBe("complete")
  expect(turnEnd("claude", lines(user, tool, duration, noise))).toBe("complete")
  expect(turnEnd("claude", lines(done, duration, user))).toBeUndefined()
  expect(turnEnd("claude", "")).toBeUndefined()
  for (const text of [
    "[Request interrupted by user]",
    "[Request interrupted by user for tool use]",
  ]) {
    const interrupt = { type: "user", message: { content: [{ type: "text", text }] } }
    expect(turnEnd("claude", lines(user, tool, interrupt, noise))).toBe("stopped")
    expect(turnEnd("claude", lines(user, tool, interrupt, user))).toBeUndefined()
  }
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
  expect(turnEnd("claude", lines(started, done, duration), now + 5000)).toBeUndefined()
  expect(turnEnd("claude", lines(agent, done, duration), now + 5000)).toBeUndefined()
  expect(
    turnEnd("claude", lines(started, agent, done, duration, notice("b1")), now),
  ).toBeUndefined()
  const both = lines(started, agent, notice("b1"), notice("a1"), done, duration)
  expect(turnEnd("claude", both, now)).toBe("complete")
  // A dev server left running must not silence the report for good
  expect(turnEnd("claude", lines(started, done, duration), now + 11 * 60_000)).toBe("complete")
})

test("a Claude turn whose background task was stopped with TaskStop is over without its notice", () => {
  const at = "2026-11-28T21:47:40.000Z"
  const now = Date.parse(at)
  // Trimmed from a live transcript; a stop leaves no <task-id> notice
  const started = {
    type: "user",
    message: { role: "user", content: [{ tool_use_id: "toolu_1", type: "tool_result" }] },
    toolUseResult: { stdout: "", backgroundTaskId: "bccu9gko5", timedOutAfterMs: 120000 },
  }
  const stop = {
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_2", name: "TaskStop", input: { task_id: "bccu9gko5" } },
      ],
      stop_reason: "tool_use",
    },
  }
  const stopped = {
    type: "user",
    message: {
      role: "user",
      content: [
        {
          tool_use_id: "toolu_2",
          type: "tool_result",
          content: '{"message":"Successfully stopped task: bccu9gko5 (…)","task_id":"bccu9gko5"}',
        },
      ],
    },
    toolUseResult: {
      message: "Successfully stopped task: bccu9gko5 (…)",
      task_id: "bccu9gko5",
      task_type: "local_bash",
    },
  }
  // A stop that came too late, as for a task that had already finished
  const refused = {
    type: "user",
    message: {
      role: "user",
      content: [
        {
          tool_use_id: "toolu_2",
          type: "tool_result",
          content:
            "<tool_use_error>Task bccu9gko5 is not running (status: completed)</tool_use_error>",
          is_error: true,
        },
      ],
    },
    toolUseResult: "Error: Task bccu9gko5 is not running (status: completed)",
  }
  const done = { type: "assistant", message: { stop_reason: "end_turn" } }
  const duration = { type: "system", subtype: "turn_duration", timestamp: at }
  expect(turnEnd("claude", lines(started, stop, stopped, done, duration), now)).toBe("complete")
  expect(turnEnd("claude", lines(started, stop, refused, done, duration), now)).toBeUndefined()
  const agent = { type: "user", toolUseResult: { status: "async_launched", agentId: "a1" } }
  const agentStopped = {
    type: "user",
    toolUseResult: { message: "Successfully stopped task: a1", task_id: "a1" },
  }
  expect(turnEnd("claude", lines(agent, agentStopped, done, duration), now)).toBe("complete")
  expect(
    turnEnd("claude", lines(started, agent, agentStopped, done, duration), now),
  ).toBeUndefined()
})

test("the result is the final message alone, cut with a pointer to the rest", () => {
  expect(resultText("idle", "s1", "all done")).toBe("all done")
  expect(resultText("exited", "s1", undefined)).toBe(
    "It left no final message; read_thread s1 shows what it did.",
  )
  expect(resultText("exited", "s1", undefined)).toContain("read_thread s1")
  expect(resultText("idle", "s1", "checking the registry", "stopped")).toBe(
    "Its turn stopped without a final message, interrupted or with an approval denied; read_thread s1 shows what it did.",
  )
  const long = resultText("idle", "s1", "x".repeat(9000))
  expect(long).toContain("x".repeat(8000) + "\n\n[cut here; read_thread s1 has the rest]")
  expect(long).not.toContain("x".repeat(8001))
})

test("a child is called stuck only after it stayed blocked", () => {
  expect(stuck("blocked", 18)).toBe(false)
  expect(stuck("blocked", 19)).toBe(true)
  expect(stuck("working", 30)).toBe(false)
  expect(stuck(undefined, 30)).toBe(false)
  // Stale by the time it would be read: the turn is over, or the parent is waiting on the child
  expect(stuck("blocked", 30, true)).toBe(false)
  expect(stuck("blocked", 30, false, true)).toBe(false)
  const child = { agent: "claude" as const, title: "List tools" }
  // An embedded Codex parent reads it only between turns, so it says when it was true
  expect(stuckText(child, "senu:3", new Date(2026, 10, 28, 9, 2, 31))).toBe(
    `[senu] As of 09:02:31, Claude "List tools" was waiting on the user in senu:3 (an approval or an answer). If its result matters, check it still is with list_agents before telling the user.`,
  )
})

test("a sweep watches an addressless launch and reports its exit once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "senu-children-"))
  try {
    const proc = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { mock } from "bun:test"
         import { MessageStore } from ${JSON.stringify(join(import.meta.dir, "../../src/mcp/store.ts"))}
         let exited = false
         const delivered = []
         const mux = () => ({ name: "tmux", exited: async () => exited, screen: async () => "Login failed" })
         mock.module(${JSON.stringify(join(import.meta.dir, "../../src/threads/live/mux.ts"))}, () => ({ mux }))
         mock.module(${JSON.stringify(join(import.meta.dir, "../../src/threads/entries.ts"))}, () => ({
           listEntries: async () => ({ entries: [] }),
         }))
         const sendPath = ${JSON.stringify(join(import.meta.dir, "../../src/mcp/send.ts"))}
         const send = await import(sendPath)
         mock.module(sendPath, () => ({ ...send, deliver: async (_thread, message) => {
           delivered.push(message)
           return "handed over"
         } }))
         const { sweep } = await import(${JSON.stringify(join(import.meta.dir, "../../src/mcp/children.ts"))})
         const from = { agent: "claude", profile: "claude-default", sessionId: "parent" }
         const launch = (state, child = null) => ({
           launch_id: crypto.randomUUID(), request_key: null, parent: "claude-default:parent", child,
           agent: "codex", profile: "codex-default", cwd: "/", mux: "tmux", pane_id: "%1",
           location: "s:1", message_id: null, state, capped: 1,
         })
         const config = { profiles: [] }
         const store = new MessageStore()
         const out = [await sweep(config, from, new Map())]
         store.recordLaunch({ ...launch("ready", "codex-default:child"), mux: "elsewhere" })
         out.push(await sweep(config, from, new Map()))
         store.recordLaunch({ ...launch("opening", "codex-default:opening"), pane_id: "",
           mux: mux().name })
         out.push(await sweep(config, from, new Map()))
         store.recordLaunch(launch("exited"))
         out.push(await sweep(config, from, new Map()))
         const starting = launch("open")
         store.recordLaunch(starting)
         out.push(await sweep(config, from, new Map()))
         const attaching = new Set([starting.launch_id])
         const watch = () => sweep(config, from, new Map(), new Map(), new Map(), attaching)
         out.push(await watch())
         exited = true
         out.push(await watch(), await watch())
         const state = store.launchIdentity(starting.launch_id)
         store.close()
         console.log(JSON.stringify({ out, delivered, state }))`,
      ],
      { env: { ...process.env, XDG_STATE_HOME: dir, TMUX: "" }, stdout: "pipe", stderr: "pipe" },
    )
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect(err).toBe("")
    // Nothing launched, then only one on another multiplexer, then one whose window isn't open,
    // then one that exited unseen, then one starting on an earlier server, then one this server
    // opened, then that launch's exit and a later sweep
    expect(JSON.parse(out)).toEqual({
      out: [false, false, false, false, false, true, false, false],
      delivered: ["[senu] Codex exited in s:1 before Senu could find its session.\n\nLogin failed"],
      state: { state: "exited", child: null },
    })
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

test("a launch registered during an empty sweep is still attached by the watcher", async () => {
  const { root, config, env } = setup()
  try {
    const script = `
      const { mock } = await import("bun:test");
      const stores = await import(process.argv[1]);
      const OriginalStore = stores.MessageStore;
      const seed = new OriginalStore();
      const attached = Promise.withResolvers();
      const from = { profile: "claude-work", sessionId: "parent" };
      const config = JSON.parse(process.argv[5]);
      let reads = 0;
      mock.module(process.argv[1], () => ({ ...stores, MessageStore: class extends OriginalStore {
        launchesBy(parent) {
          const rows = super.launchesBy(parent);
          if (++reads === 2) queueMicrotask(() => {
            seed.recordLaunch({
              launch_id: "late", request_key: null, parent: "claude-work:parent",
              child: null, agent: "codex", profile: "codex-work", cwd: "/project",
              mux: "tmux", pane_id: "%42", location: "senu:7", message_id: null,
              state: "open", capped: 1,
            });
            watchResults(config, from, "late");
          });
          return rows;
        }
        launchUpdate(id, state, child) {
          super.launchUpdate(id, state, child);
          attached.resolve();
        }
      } }));
      mock.module(process.argv[3], () => ({ listEntries: async () => ({ entries: [{
        thread: { agent: "codex", profile: "codex-work", sessionId: "child", transcript: "" },
        live: { paneId: "%42", state: "idle" },
      }] }) }));
      mock.module(process.argv[4], () => ({ mux: () => ({
        name: "tmux", exited: async () => false,
      }) }));
      const { watchResults } = await import(process.argv[2]);
      const timeout = setTimeout(() => attached.reject(new Error("watcher lost the launch")), 2000);
      try {
        watchResults(config, from);
        await attached.promise;
        console.log(JSON.stringify(seed.launchesBy("claude-work:parent")[0].child));
      } finally {
        clearTimeout(timeout);
        seed.close();
      }
    `
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        script,
        join(import.meta.dir, "../../src/mcp/store.ts"),
        join(import.meta.dir, "../../src/mcp/children.ts"),
        join(import.meta.dir, "../../src/threads/entries.ts"),
        join(import.meta.dir, "../../src/threads/live/mux.ts"),
        JSON.stringify(config),
      ],
      {
        env: { ...process.env, ...env, XDG_STATE_HOME: root, TMUX: "test" },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect({ exitCode: await proc.exited, err }).toEqual({ exitCode: 0, err: "" })
    expect(JSON.parse(out)).toBe("codex-work:child")
  } finally {
    cleanup()
  }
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
  expect(resultHeader("Result", from, "idle", "m2", ["m1"])).toBe(
    `[senu] Result from Codex "Summarize" (codex-default:c1, still open), message m2, in reply to m1.`,
  )
  expect(resultHeader("Result", from, "idle", "m3", ["m1", "q2"])).toContain(
    "message m3, in reply to m1 and q2.",
  )
  expect(resultHeader("Reply", from, "exited", "m2")).toContain(
    "(codex-default:c1, exited), message m2.",
  )
  expect(resultHeader("Result", from, "idle", "m2", ["m1"], true)).toEndWith(
    "in reply to m1. It is no longer waiting on the user.",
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

test("a launch's answer is the turn its task started, not one the user started since", () => {
  const dir = mkdtempSync(join(tmpdir(), "senu-launch-"))
  try {
    const user = (text: string) => ({ type: "user", message: { role: "user", content: text } })
    const said = (text: string, stop: string) => ({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text }], stop_reason: stop },
    })
    const duration = { type: "system", subtype: "turn_duration" }
    const write = (name: string, records: unknown[]) => {
      const path = join(dir, `${name}.jsonl`)
      writeFileSync(path, lines(...records))
      return path
    }
    const task = user(`fix the build\n\n${LAUNCH_MARK}Claude's thread "parent"`)
    const steered = write("steered", [
      { type: "permission-mode", permissionMode: "auto" },
      task,
      said("reading the logs", "tool_use"),
      {
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", content: "ok" }] },
      },
      said("fixed: a missing import", "end_turn"),
      duration,
      user("also, what's the weather"),
      said("sunny", "end_turn"),
      duration,
    ])
    expect(finalMessage("claude", steered)).toBe("sunny")
    expect(launchAnswer("claude", steered)).toEqual({
      end: "complete",
      last: "fixed: a missing import",
    })
    // Killed mid-turn: its last note isn't an answer
    const killed = write("killed", [task, said("reading the logs", "tool_use")])
    expect(launchAnswer("claude", killed, 0, Date.now(), true)).toEqual({
      end: undefined,
      last: undefined,
    })
    // A transcript without a launch prompt is left to the session's last message
    expect(launchAnswer("claude", write("plain", [user("hi"), said("hello", "end_turn")]))).toBe(
      undefined,
    )

    const event = (type: string) => ({ type: "event_msg", payload: { type } })
    const codex = write("codex", [
      record("This thread was prepared by Senu.", "developer"),
      event("task_started"),
      record(`fix the build\n\n${LAUNCH_MARK}Claude's thread "parent"`),
      record("fixed: a missing import", "assistant"),
      event("task_complete"),
      event("task_started"),
      record("thanks, now the weather?"),
      record("sunny", "assistant"),
      event("task_complete"),
    ])
    expect(launchAnswer("codex", codex)).toEqual({
      end: "complete",
      last: "fixed: a missing import",
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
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
  expect(turnEnd("claude", turn.join("\n"))).toBe("complete")
  // Unfinished until its end is written
  expect(
    turnEnd("claude", requestTurn("claude", claude.slice(0, 7), id)!.join("\n")),
  ).toBeUndefined()
  expect(requestTurn("claude", claude.slice(0, 4), id)).toBeUndefined()

  const event = (type: string) => ({ type: "event_msg", payload: { type } })
  const codex = [
    event("task_started"),
    { type: "response_item", payload: { type: "function_call_output", output: `q ${id}` } },
    event("task_complete"),
    event("task_started"),
  ].map((r) => JSON.stringify(r))
  expect(requestTurn("codex", codex, id)).toEqual(codex.slice(1, 3))
  const aborted = codex.with(2, JSON.stringify(event("turn_aborted")))
  expect(requestTurn("codex", aborted, id)).toEqual(aborted.slice(1, 3))
})

test("a Claude turn that Claude Code prompts on after an empty end still ends with its answer", () => {
  const id = "0cbb8213"
  const promptId = "1bd77c6b"
  // Trimmed from a live transcript, Claude Code 2.1.332
  const claude = [
    {
      type: "user",
      promptId,
      isMeta: true,
      origin: { kind: "peer" },
      message: { role: "user", content: `[senu] Question, message ${id}. What is 2+2?` },
    },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: "Bash", input: { command: "true" } }],
        stop_reason: "tool_use",
      },
    },
    {
      type: "user",
      promptId,
      message: { role: "user", content: [{ type: "tool_result", content: "(Bash completed)" }] },
    },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "" }],
        stop_reason: "end_turn",
      },
    },
    {
      type: "user",
      promptId,
      isMeta: true,
      turnCompanion: true,
      ownNote: true,
      message: {
        role: "user",
        content:
          "[Your previous response had no visible output. Please continue and produce a user-visible response.]",
      },
    },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "The answer is 4." }],
        stop_reason: "end_turn",
      },
    },
    { type: "system", subtype: "turn_duration" },
  ].map((r) => JSON.stringify(r))
  const turn = requestTurn("claude", claude, id)!
  expect(turn).toEqual(claude)
  expect(lastMessage("claude", turn)).toBe("The answer is 4.")
  expect(turnEnd("claude", turn.join("\n"))).toBe("complete")
})

test("a launch's result also answers a question that joined its turn, not one after it", () => {
  const user = (text: string) => ({ type: "user", message: { role: "user", content: text } })
  const said = (text: string, stop: string) => ({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }], stop_reason: stop },
  })
  const duration = { type: "system", subtype: "turn_duration" }
  const transcript = [
    user(`summarize the files\n\n${LAUNCH_MARK}Claude`),
    said("reading", "tool_use"),
    user("question q1, which language?"),
    said("summaries, and it's TypeScript", "end_turn"),
    duration,
    user("question q2, which runtime?"),
    said("summaries, and it's TypeScript", "end_turn"),
    duration,
  ].map((r) => JSON.stringify(r))
  const asked = ["q1", "q2", "q3"].map((message_id) => ({ message_id }))
  expect(sharedRequests("claude", transcript, asked)).toEqual(["q1"])
})

test("a launch result that answers a waited request reaches the parent once, by that wait", async () => {
  const { root, config, env } = setup()
  try {
    const script = `
      const { mock } = await import("bun:test");
      const { writeFileSync } = await import("node:fs");
      const [storePath, childrenPath, entries, muxPath, sendPath, transcript] = process.argv.slice(1, 7);
      const config = JSON.parse(process.argv[7]);
      const delivered = [];
      const send = await import(sendPath);
      mock.module(sendPath, () => ({ ...send, deliver: async (_to, text) => {
        delivered.push(text);
        return "ok";
      } }));
      mock.module(entries, () => ({ listEntries: async () => ({ entries: [{
        thread: { agent: "claude", profile: "claude-work", sessionId: "child", title: "child",
          transcript },
        live: { paneId: "%9", state: "idle" },
      }] }) }));
      mock.module(muxPath, () => ({ mux: () => ({ name: "tmux", exited: async () => false }) }));
      const { MessageStore } = await import(storePath);
      const { sweep } = await import(childrenPath);
      const parent = "claude-work:parent", child = "claude-work:child";
      const store = new MessageStore();
      store.launchMessage("launch-msg", parent, child, "summarize the files");
      store.launchStatus("launch-msg", "delivered");
      store.recordLaunch({
        launch_id: "l1", request_key: null, parent, child, agent: "claude",
        profile: "claude-work", cwd: "/p", mux: "tmux", pane_id: "%9", location: "senu:9",
        message_id: "launch-msg", state: "ready", capped: 1,
      });
      const asked = await store.send(parent, child, "which language?", undefined, async () => "ok");
      store.recordRequest(asked.message_id);
      const at = (ms) => new Date(Date.now() + ms).toISOString();
      const line = (type, content, ms, extra = {}) => JSON.stringify({ type, sessionId: "child",
        timestamp: at(ms), message: { role: type, content, ...extra } });
      writeFileSync(transcript, [
        line("user", "summarize the files [senu] From Claude", 100),
        line("assistant", [{ type: "text", text: "reading" }], 200, { stop_reason: "tool_use" }),
        line("user", "question " + asked.message_id + " which language?", 300),
        line("assistant", [{ type: "text", text: "summaries, in TypeScript" }], 400,
          { stop_reason: "end_turn" }),
        JSON.stringify({ type: "system", subtype: "turn_duration", timestamp: at(500) }),
      ].join("\\n") + "\\n");
      const from = { agent: "claude", profile: "claude-work", sessionId: "parent", title: "parent" };
      const wait = store.waitForReply(asked.message_id, parent, ["claude-work"], 10_000);
      const quiet = new Map();
      for (let i = 0; i < 3; i++) await sweep(config, from, quiet);
      const waited = await wait;
      const launchAnswer = store.reply({ message_id: "launch-msg", from: parent, to: child })?.text;
      const replied = store.launchesBy(parent)[0].replied;
      store.close();
      console.log(JSON.stringify({ delivered, waited: waited.reply?.text, launchAnswer, replied }));
    `
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        script,
        join(import.meta.dir, "../../src/mcp/store.ts"),
        join(import.meta.dir, "../../src/mcp/children.ts"),
        join(import.meta.dir, "../../src/threads/entries.ts"),
        join(import.meta.dir, "../../src/threads/live/mux.ts"),
        join(import.meta.dir, "../../src/mcp/send.ts"),
        join(root, "child.jsonl"),
        JSON.stringify(config),
      ],
      {
        env: { ...process.env, ...env, XDG_STATE_HOME: root, TMUX: "test" },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect({ exitCode: await proc.exited, err }).toEqual({ exitCode: 0, err: "" })
    expect(JSON.parse(out)).toEqual({
      delivered: [],
      waited: "summaries, in TypeScript",
      launchAnswer: "summaries, in TypeScript",
      // Delivered as the request's reply, it still reached the parent
      replied: 1,
    })
  } finally {
    cleanup()
  }
})

test("a child the user stopped just before it exited reports a stopped turn, not its last note", async () => {
  const { root, config, env } = setup()
  try {
    const script = `
      const { mock } = await import("bun:test");
      const { writeFileSync } = await import("node:fs");
      const [storePath, childrenPath, entries, muxPath, sendPath, transcript, agent] =
        process.argv.slice(1, 8);
      const config = JSON.parse(process.argv[8]);
      const delivered = [];
      const send = await import(sendPath);
      mock.module(sendPath, () => ({ ...send, deliver: async (_to, text) => {
        delivered.push(text);
        return "ok";
      } }));
      const profile = agent + "-work";
      mock.module(entries, () => ({ listEntries: async () => ({ entries: [{
        thread: { agent, profile, sessionId: "child", title: "child", transcript },
        live: { paneId: "%9", state: "idle" },
      }] }) }));
      mock.module(muxPath, () => ({ mux: () => ({ name: "tmux", exited: async () => true }) }));
      const { MessageStore } = await import(storePath);
      const { sweep } = await import(childrenPath);
      const parent = "claude-work:parent", child = profile + ":child";
      const store = new MessageStore();
      store.launchMessage("launch-msg", parent, child, "fix the build");
      store.launchStatus("launch-msg", "delivered");
      store.recordLaunch({
        launch_id: "l1", request_key: null, parent, child, agent, profile, cwd: "/p",
        mux: "tmux", pane_id: "%9", location: "senu:9", message_id: "launch-msg",
        state: "ready", capped: 1,
      });
      const at = (ms) => new Date(Date.now() + ms).toISOString();
      const claude = (type, content, ms, extra = {}) => JSON.stringify({ type,
        sessionId: "child", timestamp: at(ms), message: { role: type, content, ...extra } });
      const codex = (type, payload, ms) => JSON.stringify({ type, timestamp: at(ms), payload });
      writeFileSync(transcript, (agent === "claude"
        ? [
            claude("user", "fix the build launch-msg", 100),
            claude("assistant", [{ type: "text", text: "Let me check the config" }], 200,
              { stop_reason: "tool_use" }),
            claude("user", [{ type: "text", text: "[Request interrupted by user]" }], 300),
          ]
        : [
            codex("event_msg", { type: "task_started" }, 100),
            codex("response_item", { type: "message", role: "assistant",
              content: [{ type: "output_text", text: "Let me check the config" }] }, 200),
            codex("event_msg", { type: "turn_aborted" }, 300),
          ]).join("\\n") + "\\n");
      const from = { agent: "claude", profile: "claude-work", sessionId: "parent", title: "parent" };
      await sweep(config, from, new Map());
      store.close();
      console.log(JSON.stringify(delivered));
    `
    for (const agent of ["claude", "codex"]) {
      const proc = Bun.spawn(
        [
          process.execPath,
          "-e",
          script,
          join(import.meta.dir, "../../src/mcp/store.ts"),
          join(import.meta.dir, "../../src/mcp/children.ts"),
          join(import.meta.dir, "../../src/threads/entries.ts"),
          join(import.meta.dir, "../../src/threads/live/mux.ts"),
          join(import.meta.dir, "../../src/mcp/send.ts"),
          join(root, `${agent}.jsonl`),
          agent,
          JSON.stringify(config),
        ],
        {
          env: { ...process.env, ...env, XDG_STATE_HOME: join(root, agent), TMUX: "test" },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect({ exitCode: await proc.exited, err }).toEqual({ exitCode: 0, err: "" })
      const delivered: string[] = JSON.parse(out)
      expect(delivered).toEqual([expect.stringContaining("Its turn stopped without")])
      expect(delivered[0]).not.toContain("Let me check")
    }
  } finally {
    cleanup()
  }
})

/** Sweeps for the reply to a question whose answer is in the child's transcript. With `sent`,
 * the child already sent a separate note with the same text. */
async function askChild({
  sent = false,
  late = false,
  empty = false,
  group,
}: {
  sent?: boolean
  late?: boolean
  empty?: boolean
  group?: "deliver" | "wait" | "separate"
} = {}) {
  const { config } = setup()
  const state = join(config.profiles[0]!.home, "..", "state")
  try {
    const src = (f: string) => JSON.stringify(join(import.meta.dir, "../../src/mcp", f))
    const proc = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { mkdirSync, writeFileSync } from "node:fs"
         import { mock } from "bun:test"
         import { join } from "node:path"
         import { MessageStore } from ${src("store.ts")}
         const delivered = []
         const send = await import(${src("send.ts")})
         mock.module(${src("send.ts")}, () => ({ ...send, deliver: async (_to, text) => {
           delivered.push(text)
           return "ok"
         } }))
         const { sweep } = await import(${src("children.ts")})
         const config = JSON.parse(process.env.SENU_TEST_CONFIG)
         const store = new MessageStore()
         const asked = await store.send("codex-work:parent", "claude-work:child", "question?", undefined, async () => "ok")
         store.recordRequest(asked.message_id)
         const group = process.env.GROUP
         const second = group && await store.send("codex-work:parent", "claude-work:child",
           "another question?", undefined, async () => "ok")
         if (second) store.recordRequest(second.message_id)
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
           ...(process.env.EMPTY
             ? [line("assistant", [{ type: "text", text: "" }], 600, { stop_reason: "end_turn" })]
             : [
                 line("assistant", [{ type: "text", text: "Thinking about it." }], 500, { stop_reason: "tool_use" }),
                 ...(second && group !== "separate"
                   ? [line("user", "Message ID: " + second.message_id + " another question?", 550)] : []),
                 line("assistant", [{ type: "text", text: "the answer is 42" }], 600, { stop_reason: "end_turn" }),
               ]),
           ...(second && group === "separate" ? [
             line("user", "Message ID: " + second.message_id + " another question?", 650),
             line("assistant", [{ type: "text", text: "the answer is 42" }], 660, { stop_reason: "end_turn" }),
           ] : []),
           line("user", "the user's next prompt", 700),
           line("assistant", [{ type: "text", text: "working on it" }], 800, { stop_reason: "tool_use" }),
         ].join("\\n") + "\\n")
         if (process.env.SENT) await store.send("claude-work:child", "codex-work:parent", "the answer is 42", undefined, async () => "ok")
         const waiting = second && group === "wait"
           ? store.waitForReply(second.message_id, "codex-work:parent", ["claude-work"], 1000) : undefined
         for (let i = 0; i < 3; i++) passes.push(await sweep(config, from, quiet, new Map(), found))
         const replies = store.db.query('SELECT "from", text, reply_to FROM messages WHERE reply_to = ?').all(asked.message_id)
         const reply = (message_id) => store.reply({ message_id, from: "codex-work:parent", to: "claude-work:child" })
         const answer = reply(asked.message_id)?.text
         const replyIds = second && [reply(asked.message_id)?.message_id, reply(second.message_id)?.message_id]
         const waited = (await waiting)?.reply?.message_id
         store.close()
         console.log(JSON.stringify({ passes, replies, answer, asked: asked.message_id, replyIds, waited, delivered }))`,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          XDG_STATE_HOME: state,
          SENU_TEST_CONFIG: JSON.stringify(config),
          ...(sent ? { SENT: "1" } : {}),
          ...(late ? { LATE: "1" } : {}),
          ...(empty ? { EMPTY: "1" } : {}),
          ...(group ? { GROUP: group } : {}),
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
  const { passes, replies, asked } = await askChild()
  // Quiet for one sweep first; then it's sent, and nothing is owed after
  expect(passes).toEqual([true, true, false])
  expect(replies).toEqual([
    { from: "claude-work:child", text: "the answer is 42", reply_to: asked },
  ])
})

test("a question's recipient missed at first is found once its transcript appears", async () => {
  const { passes, replies, asked } = await askChild({ late: true })
  expect(passes).toEqual([true, true, true, false])
  expect(replies).toEqual([
    { from: "claude-work:child", text: "the answer is 42", reply_to: asked },
  ])
})

test("a question whose turn ended with an empty final message is answered for it", async () => {
  const { passes, replies, asked } = await askChild({ empty: true })
  expect(passes).toEqual([true, true, false])
  expect(replies).toEqual([
    {
      from: "claude-work:child",
      text: "It left no final message; read_thread child shows what it did.",
      reply_to: asked,
    },
  ])
})

test("a question still gets a correlated reply after a separate note with the same text", async () => {
  const { passes, replies, answer, asked } = await askChild({ sent: true })
  expect(passes).toEqual([true, true, false])
  expect(replies).toEqual([
    { from: "claude-work:child", text: "the answer is 42", reply_to: asked },
  ])
  expect(answer).toBe("the answer is 42")
})

test("questions that share a turn get one answer by delivery or through the active wait", async () => {
  const delivered = await askChild({ group: "deliver" })
  expect(delivered.delivered).toHaveLength(1)
  expect(delivered.replyIds).toEqual([expect.any(String), delivered.replyIds[0]])

  const waited = await askChild({ group: "wait" })
  expect(waited.delivered).toEqual([])
  expect(waited.waited).toBeString()
  expect(waited.replyIds).toEqual([waited.waited, waited.waited])
})

test("questions in separate turns get separate replies even when the text matches", async () => {
  const { delivered, replyIds } = await askChild({ group: "separate" })
  expect(delivered).toHaveLength(2)
  expect(replyIds).toEqual([expect.any(String), expect.any(String)])
  expect(replyIds[0]).not.toBe(replyIds[1])
})

test("a request's turn is read again only once its transcript changes, from the request on", () => {
  const dir = mkdtempSync(join(tmpdir(), "senu-turn-"))
  try {
    const path = join(dir, "peer.jsonl")
    const id = "11111111-1111-4111-8111-111111111111"
    const pad = (text: string) => JSON.stringify({ type: "note", text })
    const asked = JSON.stringify({ type: "user", message: { role: "user", content: `${id} q?` } })
    const before = pad("x".repeat(id.length))
    writeFileSync(path, `${before}\n${asked}\n`)
    const first = readTurn("claude", path, id)!
    expect(first.turn?.[0]).toBe(asked)
    expect(first.offset).toBe(Buffer.byteLength(before) + 1)
    expect(first.endOffset).toBe(Buffer.byteLength(`${before}\n${asked}\n`))
    // Unchanged, it isn't read at all
    expect(readTurn("claude", path, id, first)).toBe(first)
    // Changed, it's read from the request's line: an earlier line naming the ID is never reached
    writeFileSync(path, `${pad(id)}\n${asked}\nmore\n`)
    expect(readTurn("claude", path, id, first)?.turn).toEqual([asked, "more", ""])
    // Rewritten shorter than the offset, it's read whole again
    writeFileSync(path, `${asked}\n`)
    expect(readTurn("claude", path, id, first)).toMatchObject({ offset: 0, turn: [asked, ""] })
    expect(readTurn("claude", join(dir, "missing.jsonl"), id)).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a request to a peer that quit mid-turn is closed, once it stays gone", async () => {
  const { root, config, env } = setup()
  try {
    const script = `
      const { mock } = await import("bun:test");
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const [storePath, childrenPath, entries, muxPath] = process.argv.slice(1, 5);
      const config = JSON.parse(process.argv[5]);
      const live = process.argv[6] === "live";
      const peer = { agent: "claude", profile: "claude-work", sessionId: "peer", title: "peer" };
      mock.module(entries, () => ({ listEntries: async () => ({
        entries: live ? [{ thread: peer, live: { paneId: "%3", state: "busy" } }] : [],
        failed: [],
      }) }));
      mock.module(muxPath, () => ({ mux: () => ({ name: "tmux", exited: async () => false }) }));
      const { MessageStore } = await import(storePath);
      const { sweep } = await import(childrenPath);
      const store = new MessageStore();
      const parent = "claude-work:parent";
      const asked = await store.send(parent, "claude-work:peer", "q?", undefined, async () => "ok");
      store.recordRequest(asked.message_id);
      const dir = join(config.profiles[2].home, "projects", "w");
      mkdirSync(dir, { recursive: true });
      const line = (type, content, extra = {}) => JSON.stringify({ type, sessionId: "peer",
        cwd: "/w", timestamp: new Date().toISOString(), message: { role: type, content, ...extra } });
      writeFileSync(join(dir, "peer.jsonl"), [
        line("user", "Message ID: " + asked.message_id + " q?"),
        line("assistant", [{ type: "text", text: "looking" }], { stop_reason: "tool_use" }),
        ...(process.argv[6] === "stopped"
          ? [line("user", [{ type: "text", text: "[Request interrupted by user]" }])]
          : []),
      ].join("\\n") + "\\n");
      const from = { agent: "claude", profile: "claude-work", sessionId: "parent", title: "p",
        home: config.profiles[2].home };
      const quiet = new Map(), found = new Map(), turns = new Map(), missing = new Map();
      const passes = [];
      for (let i = 0; i < 3; i++)
        passes.push(await sweep(config, from, quiet, new Map(), found, new Set(), turns, missing));
      const replies = store.db.query('SELECT text FROM messages WHERE reply_to = ?')
        .all(asked.message_id).map((m) => m.text);
      const open = store.openRequests(parent, 0).length;
      store.close();
      console.log(JSON.stringify({ passes, replies, open }));
    `
    const run = async (mode: string) => {
      const proc = Bun.spawn(
        [
          process.execPath,
          "-e",
          script,
          join(import.meta.dir, "../../src/mcp/store.ts"),
          join(import.meta.dir, "../../src/mcp/children.ts"),
          join(import.meta.dir, "../../src/threads/entries.ts"),
          join(import.meta.dir, "../../src/threads/live/mux.ts"),
          JSON.stringify(config),
          mode,
        ],
        {
          env: { ...process.env, ...env, XDG_STATE_HOME: join(root, mode), TMUX: "test" },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect({ exitCode: await proc.exited, err }).toEqual({ exitCode: 0, err: "" })
      return JSON.parse(out)
    }
    // Still running mid-turn, it still owes the reply
    expect(await run("live")).toEqual({ passes: [true, true, true], replies: [], open: 1 })
    const gone = await run("gone")
    expect(gone.passes).toEqual([true, true, false])
    expect(gone.replies).toEqual([expect.stringContaining("It left no final message")])
    expect(gone.open).toBe(0)
    // One the user stopped just before it quit was stopped, and its note isn't the reply
    const stopped = await run("stopped")
    expect(stopped.replies).toEqual([expect.stringContaining("Its turn stopped without")])
    expect(stopped.open).toBe(0)
  } finally {
    cleanup()
  }
})
