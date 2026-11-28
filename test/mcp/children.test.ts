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
  LAUNCH_MARK,
  sharedRequests,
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
  // Stale by the time it would be read: the turn is over, or the parent is waiting on the child
  expect(stuck("blocked", 30, true)).toBe(false)
  expect(stuck("blocked", 30, false, true)).toBe(false)
  const child = { agent: "claude" as const, title: "List tools" }
  expect(stuckText(child, "senu:3")).toBe(
    `[senu] Claude "List tools" is waiting on the user in senu:3 (an approval or an answer); tell the user if its result matters.`,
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

/** Sweeps for the reply to a question whose answer is in the child's transcript. With `sent`,
 * the child already sent a separate note with the same text. */
async function askChild({
  sent = false,
  late = false,
  group,
}: {
  sent?: boolean
  late?: boolean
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
           line("assistant", [{ type: "text", text: "Thinking about it." }], 500, { stop_reason: "tool_use" }),
           ...(second && group !== "separate"
             ? [line("user", "Message ID: " + second.message_id + " another question?", 550)] : []),
           line("assistant", [{ type: "text", text: "the answer is 42" }], 600, { stop_reason: "end_turn" }),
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
