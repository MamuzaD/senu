import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { statSync } from "node:fs"
import { join } from "node:path"

import { DeliveryUncertainError } from "~/mcp/delivery.ts"
import { launchFor } from "~/mcp/send.ts"
import { MessageStore, type Message } from "~/mcp/store.ts"

import { cleanup, setup } from "../chats.ts"

afterEach(cleanup)

const from = "codex-personal:questioner"
const to = "claude-work:peer"
const profiles = ["codex-personal", "claude-work"]

const abandonWait = (db: Database, id: string) =>
  db.query("INSERT INTO waits (message_id, until) VALUES (?, ?)").run(id, Date.now() + 60_000)

async function rejects(promise: Promise<unknown>, text: string) {
  const error = await promise.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(Error)
  expect(String(error)).toContain(text)
}

test("separate connections correlate delivered replies and reject other conversations", async () => {
  const { root } = setup()
  const path = join(root, "messages.sqlite")
  const a = new MessageStore(path)
  const b = new MessageStore(path)
  try {
    const question = await a.send(from, to, "question", undefined, async () => "queued in Codex")
    expect(question.delivery).toBe("queued in Codex")
    for (const file of [path, `${path}-wal`]) expect(statSync(file).mode & 0o777).toBe(0o600)
    const original = a.sent(question.message_id, from, profiles)
    await b.send(to, from, "unrelated", undefined, async () => "delivered")
    expect(a.reply(original)).toBeNull()
    await rejects(
      b.send(
        "claude-work:someone-else",
        from,
        "wrong peer",
        question.message_id,
        async () => "delivered",
      ),
      "Reply target not found",
    )
    await rejects(
      b.send(
        to,
        "codex-personal:other",
        "wrong recipient",
        question.message_id,
        async () => "delivered",
      ),
      "Reply target not found",
    )
    expect(() => b.sent(question.message_id, to, profiles)).toThrow("Message not found")
    expect(() => a.sent(question.message_id, from, ["codex-personal"])).toThrow("Message not found")
    const reply = await b.send(to, from, "answer", question.message_id, async () => "delivered")
    expect(a.reply(original)).toMatchObject({
      message_id: reply.message_id,
      from: to,
      to: from,
      text: "answer",
      reply_to: question.message_id,
      status: "delivered",
      created_at: expect.any(Number),
    })
  } finally {
    a.close()
    b.close()
  }
})

test("a fast reply can arrive before send returns, but failed deliveries never become replies", async () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "messages.sqlite"))
  try {
    const question = await store.send(from, to, "question", undefined, async (id) => {
      await store.send(to, from, "fast answer", id, async () => "delivered")
      return "delivered"
    })
    expect(store.reply(store.sent(question.message_id, from, profiles))?.text).toBe("fast answer")
    const next = await store.send(from, to, "next", undefined, async () => "delivered")
    let failedId = ""
    await rejects(
      store.send(to, from, "lost answer", next.message_id, async (id) => {
        failedId = id
        expect(store.reply(store.sent(next.message_id, from, profiles))).toBeNull()
        throw new Error("transport failed")
      }),
      "transport failed",
    )
    expect(store.reply(store.sent(next.message_id, from, profiles))).toBeNull()
    expect(() => store.sent(failedId, to, profiles)).toThrow("Message delivery failed")
    await rejects(
      store.send(from, to, "reply to failure", failedId, async () => "delivered"),
      "Reply target not found",
    )
  } finally {
    store.close()
  }
})

test("wait finds replies from another process and repeated waits return the same answer", async () => {
  const { root } = setup()
  const path = join(root, "messages.sqlite")
  const store = new MessageStore(path)
  let child: ReturnType<typeof Bun.spawn> | undefined
  try {
    const question = await store.send(from, to, "question", undefined, async () => "delivered")
    const waiting = store.waitForReply(question.message_id, from, profiles, 2_000)
    child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { MessageStore } = await import(process.argv[1]);
         const store = new MessageStore(process.argv[2]);
         try { await store.send(process.argv[3], process.argv[4], "cross-process answer", process.argv[5], async () => "delivered"); }
         finally { store.close(); }`,
        join(import.meta.dir, "../../src/mcp/store.ts"),
        path,
        to,
        from,
        question.message_id,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    const result = await waiting
    expect(await child.exited).toBe(0)
    expect(result).toMatchObject({
      message_id: question.message_id,
      timed_out: false,
      reply: { from: to, text: "cross-process answer" },
    })
    expect(await store.waitForReply(question.message_id, from, profiles, 1)).toEqual(result)
  } finally {
    if (child && child.exitCode === null) {
      child.kill()
      await child.exited
    }
    store.close()
  }
})

test("timeout preserves late replies; cancellation and access errors end waits", async () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "messages.sqlite"))
  try {
    const question = await store.send(from, to, "question", undefined, async () => "delivered")
    const id = question.message_id
    expect(await store.waitForReply(id, from, profiles, 1)).toEqual({
      message_id: id,
      timed_out: true,
      reply: null,
    })
    const abort = new AbortController()
    const waiting = store.waitForReply(id, from, profiles, 60_000, abort.signal)
    abort.abort()
    await rejects(waiting, "abort")
    await rejects(store.waitForReply(id, to, profiles, 1), "Message not found")
    await rejects(store.waitForReply(id, from, ["codex-personal"], 1), "Message not found")
    await rejects(store.waitForReply(id, from, profiles, 60_001), "timeout_ms")
    await store.send(to, from, "late answer", id, async () => "delivered")
    expect((await store.waitForReply(id, from, profiles, 1)).reply?.text).toBe("late answer")
  } finally {
    store.close()
  }
})

test("a reply is delivered only when its sender is not waiting for it", async () => {
  const { root } = setup()
  const path = join(root, "messages.sqlite")
  const asker = new MessageStore(path)
  const peer = new MessageStore(path)
  const delivered: string[] = []
  const deliver = (text: string) => async () => {
    delivered.push(text)
    return "delivered"
  }
  try {
    const question = await asker.send(from, to, "question", undefined, async () => "delivered")
    const id = question.message_id
    const waiting = asker.waitForReply(id, from, profiles, 2_000)
    const held = await peer.send(to, from, "awaited answer", id, deliver("awaited answer"))
    expect(held.delivery).toBe("returned to the waiting sender")
    expect((await waiting).reply).toMatchObject({
      message_id: held.message_id,
      text: "awaited answer",
    })
    const later = await peer.send(to, from, "follow-up", id, deliver("follow-up"))
    expect(later.delivery).toBe("delivered")

    const second = await asker.send(from, to, "second", undefined, async () => "delivered")
    expect((await asker.waitForReply(second.message_id, from, profiles, 1)).timed_out).toBe(true)
    await peer.send(to, from, "after timeout", second.message_id, deliver("after timeout"))

    const third = await asker.send(from, to, "third", undefined, async () => "delivered")
    const abort = new AbortController()
    const cancelled = asker.waitForReply(third.message_id, from, profiles, 60_000, abort.signal)
    abort.abort()
    await rejects(cancelled, "abort")
    await peer.send(to, from, "after cancel", third.message_id, deliver("after cancel"))

    expect(delivered).toEqual(["follow-up", "after timeout", "after cancel"])
  } finally {
    asker.close()
    peer.close()
  }
})

test("a wait keeps returning its first reply after an earlier one is delivered late", async () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "messages.sqlite"))
  try {
    const question = await store.send(from, to, "question", undefined, async () => "delivered")
    const id = question.message_id
    const slow = Promise.withResolvers<string>()
    const early = store.send(to, from, "sent first", id, () => slow.promise)
    await store.send(to, from, "delivered first", id, async () => "delivered")
    const first = await store.waitForReply(id, from, profiles, 1)
    expect(first.reply?.text).toBe("delivered first")
    slow.resolve("delivered")
    await early
    expect(await store.waitForReply(id, from, profiles, 1)).toEqual(first)
  } finally {
    store.close()
  }
})

test("sending drops messages older than a week, with their pinned replies and requests", async () => {
  const { root } = setup()
  const path = join(root, "messages.sqlite")
  const store = new MessageStore(path)
  const db = new Database(path)
  const count = (table: string) =>
    db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n
  try {
    const old = await store.send(from, to, "old question", undefined, async () => "delivered")
    store.recordRequest(old.message_id)
    await store.send(to, from, "old answer", old.message_id, async () => "delivered")
    void store.send(from, to, "never delivered", undefined, () => new Promise(() => {}))
    expect((await store.waitForReply(old.message_id, from, profiles, 1)).reply?.text).toBe(
      "old answer",
    )
    expect([count("messages"), count("answers"), count("requests")]).toEqual([3, 1, 1])
    const week = 7 * 24 * 60 * 60 * 1000
    db.run("UPDATE messages SET created_at = ?", [Date.now() - week + 60_000])
    const kept = await store.send(from, to, "inside the week", undefined, async () => "delivered")
    expect(count("messages")).toBe(4)
    db.run("UPDATE messages SET created_at = ? WHERE message_id != ?", [
      Date.now() - week - 1,
      kept.message_id,
    ])
    const fresh = await store.send(from, to, "fresh", undefined, async () => "delivered")
    expect([count("messages"), count("answers"), count("requests")]).toEqual([2, 0, 0])
    expect(store.sent(fresh.message_id, from, profiles).text).toBe("fresh")
    expect(() => store.sent(old.message_id, from, profiles)).toThrow("Message not found")
    await rejects(
      store.send(to, from, "too late", old.message_id, async () => "delivered"),
      "Reply target not found",
    )
  } finally {
    db.close()
    store.close()
  }
})

test("a reply offered to a wait that ended without claiming it is delivered instead", async () => {
  const { root } = setup()
  const path = join(root, "messages.sqlite")
  const store = new MessageStore(path)
  const db = new Database(path)
  try {
    const question = await store.send(from, to, "question", undefined, async () => "delivered")
    const id = question.message_id
    abandonWait(db, id)
    let delivered = false
    const deliver = async () => {
      delivered = true
      return "delivered"
    }
    const reply = await store.send(to, from, "answer", id, deliver, { claimWindowMs: 30 })
    expect([reply.delivery, delivered]).toEqual(["delivered", true])
    expect((await store.waitForReply(id, from, profiles, 1)).reply?.text).toBe("answer")
    await rejects(
      store.send(from, to, "next", undefined, async () => {
        throw new Error("socket closed")
      }),
      "Not delivered: socket closed",
    )
  } finally {
    db.close()
    store.close()
  }
})

test("a send that waits has its wait in place before delivery, so a fast reply is not also delivered", async () => {
  const { root } = setup()
  const path = join(root, "messages.sqlite")
  const asker = new MessageStore(path)
  const peer = new MessageStore(path)
  try {
    let delivered = false
    let replying: Promise<{ delivery: string }> | undefined
    const question = await asker.send(
      from,
      to,
      "question",
      undefined,
      async (id) => {
        replying = peer.send(to, from, "fast answer", id, async () => {
          delivered = true
          return "delivered"
        })
        return "delivered"
      },
      { waitMs: 2_000 },
    )
    const waited = await asker.waitForReply(question.message_id, from, profiles, 2_000)
    expect(waited.reply?.text).toBe("fast answer")
    expect([(await replying!).delivery, delivered]).toEqual([
      "returned to the waiting sender",
      false,
    ])
  } finally {
    asker.close()
    peer.close()
  }
})

test("only a message with reply_to answers a waiting peer; one without it starts a turn", async () => {
  const { root } = setup()
  const path = join(root, "messages.sqlite")
  const asker = new MessageStore(path)
  const peer = new MessageStore(path)
  try {
    const first = await asker.send(from, to, "question", undefined, async () => "delivered")
    const waiting = asker.waitForReply(first.message_id, from, profiles, 2_000)
    let delivered = false
    const question = await peer.send(to, from, "my own question", undefined, async () => {
      delivered = true
      return "delivered"
    })
    expect([question.delivery, delivered]).toEqual(["delivered", true])
    const answer = await peer.send(to, from, "answer", first.message_id, async () => "delivered")
    expect(answer.delivery).toBe("returned to the waiting sender")
    expect((await waiting).reply?.text).toBe("answer")
  } finally {
    asker.close()
    peer.close()
  }
})

test("a progress note to a waiting parent is delivered, not taken as the reply", async () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "note.sqlite"))
  const parent = "claude-work:parent"
  const child = "codex-work:child"
  const id = crypto.randomUUID()
  try {
    store.launchMessage(id, parent, child, "do the task", Date.now() + 2_000)
    store.launchStatus(id, "delivered")
    const note = await store.send(child, parent, "starting", undefined, async () => "handed")
    expect(note.delivery).toBe("handed")
    expect(store.reply({ message_id: id, from: parent, to: child } as Message)).toBeNull()
  } finally {
    store.close()
  }
})

test("a launch result is correlated and survives reopening the parent's store", async () => {
  const { root } = setup()
  const path = join(root, "launch.sqlite")
  const id = crypto.randomUUID()
  const parent = "codex-work:parent"
  const child = "codex-work:child"
  const a = new MessageStore(path)
  a.launchMessage(id, parent, child, "do the task")
  a.launchStatus(id, "delivered")
  a.close()
  const b = new MessageStore(path)
  try {
    await b.send(child, parent, "done", id, async () => "submitted")
    const reply = await b.waitForReply(id, parent, ["codex-work"], 100)
    expect(reply.reply?.text).toBe("done")
    expect(reply.reply?.from).toBe(child)
    expect(() => b.checkReply("codex-work:other", parent, id)).toThrow()
    expect(() => b.sent(id, parent, ["codex-personal"])).toThrow()
  } finally {
    b.close()
  }
})

test("uncertain submissions retain a correlation ID and accept a later reply", async () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "uncertain.sqlite"))
  try {
    let attempts = 0
    const sent = await store.send(from, to, "question", undefined, () => {
      attempts++
      return Promise.reject(new DeliveryUncertainError("acceptance is unknown"))
    })
    expect(sent).toMatchObject({ uncertain: true, delivery: "acceptance is unknown" })
    expect(attempts).toBe(1)
    await store.send(to, from, "late reply", sent.message_id, async () => "submitted")
    expect((await store.waitForReply(sent.message_id, from, profiles, 100)).reply?.text).toBe(
      "late reply",
    )
  } finally {
    store.close()
  }
})

test("an uncertain reply remains available to every question it answers", async () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "uncertain-reply.sqlite"))
  try {
    const deliver = async () => "handed over"
    const first = await store.send(from, to, "first", undefined, deliver, { request: true })
    const second = await store.send(from, to, "second", undefined, deliver, { request: true })
    const reply = await store.send(
      to,
      from,
      "done",
      first.message_id,
      () => Promise.reject(new DeliveryUncertainError("acknowledgement lost")),
      { alsoAnswers: [second.message_id] },
    )
    expect(reply).toMatchObject({ uncertain: true })
    expect(store.openRequests(from, 0)).toEqual([])
    for (const question of [first, second]) {
      expect(await store.waitForReply(question.message_id, from, profiles, 100)).toMatchObject({
        timed_out: false,
        reply: { message_id: reply.message_id, text: "done" },
      })
    }
  } finally {
    store.close()
  }
})

test("a request is recorded before delivery and a later write failure retains the message ID", async () => {
  const { root } = setup()
  const path = join(root, "send-write.sqlite")
  const store = new MessageStore(path)
  const db = new Database(path)
  try {
    db.exec(`
      CREATE TRIGGER reject_request BEFORE INSERT ON requests
      BEGIN SELECT RAISE(ABORT, 'request write failed'); END;
    `)
    let attempts = 0
    const deliver = async () => {
      attempts++
      return "handed over"
    }
    await rejects(
      store.send(from, to, "first", undefined, deliver, { request: true }),
      "request write failed",
    )
    expect(attempts).toBe(0)
    db.exec(`
      DROP TRIGGER reject_request;
      CREATE TRIGGER reject_status BEFORE UPDATE OF status ON messages
      BEGIN SELECT RAISE(ABORT, 'status write failed'); END;
    `)
    const sent = await store.send(from, to, "second", undefined, deliver, { request: true })
    expect(attempts).toBe(1)
    expect(sent).toMatchObject({ warning: expect.stringContaining("Do not resend") })
    expect(store.sent(sent.message_id, from, profiles).text).toBe("second")
  } finally {
    db.close()
    store.close()
  }
})

test("a launch is found by its request key from another process and reports its reply", async () => {
  const { root } = setup()
  const path = join(root, "launches.sqlite")
  const parent = "claude-work:parent"
  const child = "codex-work:child"
  const message_id = crypto.randomUUID()
  const launch = {
    launch_id: crypto.randomUUID(),
    request_key: `${parent} r1`,
    parent,
    child: null,
    agent: "codex" as const,
    profile: "codex-work",
    cwd: "/work",
    mux: "tmux",
    pane_id: "%7",
    location: "s:2",
    message_id,
    state: "open" as const,
    capped: 0,
  }
  const a = new MessageStore(path)
  a.launchMessage(message_id, parent, child, "do the task")
  a.launchStatus(message_id, "delivered")
  a.recordLaunch(launch)
  expect(() => a.recordLaunch({ ...launch, launch_id: crypto.randomUUID() })).toThrow()
  a.close()
  const b = new MessageStore(path)
  try {
    expect(b.launchFor("claude-work:other r1")).toBeNull()
    expect(b.launchFor(launch.request_key)).toMatchObject({ pane_id: "%7", child: null })
    b.launchUpdate(launch.launch_id, "ready", child)
    b.launchUpdate(launch.launch_id, "gone")
    expect(b.launchFor(launch.request_key)).toMatchObject({ state: "gone", child })
    expect(b.launchesBy(parent)[0]!.replied).toBe(0)
    // A question or a progress note isn't the result, nor is a reply that wasn't delivered
    await b.send(child, parent, "which branch?", undefined, async () => "submitted", { waitMs: 1 })
    await b.send(child, parent, "starting", undefined, async () => "submitted")
    await rejects(
      b.send(child, parent, "done", message_id, () => Promise.reject(new Error("gone"))),
      "Not delivered",
    )
    expect(b.launchesBy(parent)[0]!.replied).toBe(0)
    await b.send(child, parent, "done", message_id, async () => "submitted")
    expect(b.launchesBy(parent)[0]!.replied).toBe(1)
    expect(b.launchesBy(child)).toEqual([])
    // Only one writer claims a result, and only from the state it saw
    expect(b.claimLaunch(launch.launch_id, 1000)).toBe(true)
    expect(b.claimLaunch(launch.launch_id, 2000)).toBe(false)
    // A server that died mid-report loses its claim once it's stale
    expect(b.claimLaunch(launch.launch_id, 62_000)).toBe(true)
    expect(b.launchResult(launch.launch_id, "claimed", "reported")).toBe(true)
    expect(b.launchesBy(parent)[0]!.result).toBe("reported")
    // A reported result reached the parent, by whichever message carried it
    const other = { ...launch, launch_id: crypto.randomUUID(), request_key: `${parent} r2` }
    b.recordLaunch({ ...other, child, pane_id: "%8", message_id: crypto.randomUUID() })
    expect(b.launchesBy(parent)[0]!.replied).toBe(0)
    expect(b.claimLaunch(other.launch_id)).toBe(true)
    expect(b.launchResult(other.launch_id, "claimed", "reported")).toBe(true)
    expect(b.launchesBy(parent)[0]!.replied).toBe(1)
    // Reported, so a stuck notice would be stale
    expect(b.launchNudged(launch.launch_id)).toBe(false)
  } finally {
    b.close()
  }
})

test("a launched session finds its parent, and only its own newest launch", () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "launch-of.sqlite"))
  const launch = (child: string | null, parent: string, message_id: string | null) => ({
    launch_id: crypto.randomUUID(),
    request_key: null,
    parent,
    child,
    agent: "codex" as const,
    profile: "codex-work",
    cwd: "/work",
    mux: "rex",
    pane_id: "s/b",
    location: "s:2",
    message_id,
    state: "ready" as const,
    capped: 1,
  })
  store.recordLaunch(launch("codex-work:child", "claude-work:first", "m1"))
  expect(store.launchOf("codex-work:child")).toMatchObject({
    parent: "claude-work:first",
    message_id: "m1",
    capped: 1,
  })
  expect(store.launchOf("codex-work:other")).toBeUndefined()
  store.close()
})

test("an embedded Codex is held to its launch by its pane until its thread is known", () => {
  const { root } = setup()
  const path = join(root, "launch-in.sqlite")
  const store = new MessageStore(path)
  const db = new Database(path)
  try {
    const launch = (launch_id: string, capped: number, child: string | null = null) => ({
      launch_id,
      request_key: null,
      parent: "claude-work:parent",
      child,
      agent: "codex" as const,
      profile: "codex-work",
      cwd: "/work",
      mux: "rex",
      pane_id: `s/${launch_id}`,
      location: "s:2",
      message_id: null,
      state: "open" as const,
      capped,
    })
    store.recordLaunch(launch("embedded", 1))
    const child = { profile: "codex-work", sessionId: "unknown" }
    expect(launchFor(store, child, "s/embedded", "rex")).toMatchObject({
      launch_id: "embedded",
      parent: "claude-work:parent",
      capped: 1,
    })
    expect(launchFor(store, child, "s/embedded", "tmux")).toBeUndefined()
    expect(launchFor(store, { ...child, profile: "codex-personal" }, "s/embedded", "rex")).toBe(
      undefined,
    )
    expect(launchFor(store, child, "s/other", "rex")).toBeUndefined()
    expect(launchFor(store, child, undefined, "rex")).toBeUndefined()
    // A launch seen exiting no longer owns whatever runs in its pane
    store.launchUpdate("embedded", "exited")
    expect(launchFor(store, child, "s/embedded", "rex")).toBeUndefined()

    // Age never lifts a cap: only uncapped launches are forgotten after a week
    store.recordLaunch(launch("old-capped", 1, "codex-work:capped"))
    store.recordLaunch(launch("old-free", 0, "codex-work:free"))
    db.query("UPDATE launches SET created_at = 0").run()
    store.recordLaunch(launch("new", 0, "codex-work:new"))
    expect(store.launchOf("codex-work:capped")?.capped).toBe(1)
    expect(store.launchOf("codex-work:free")).toBeUndefined()
  } finally {
    db.close()
    store.close()
  }
})

test("a request, delivered or maybe, stays open until it's answered or claimed, and is claimed once", async () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "requests.sqlite"))
  const deliver = async () => "handed over"
  const asked = await store.send("claude-work:a", "codex-work:b", "question?", undefined, deliver)
  const answered = await store.send("claude-work:a", "codex-work:b", "another?", undefined, deliver)
  const unsure = await store.send("claude-work:a", "codex-work:c", "maybe?", undefined, () =>
    Promise.reject(new DeliveryUncertainError("disconnected")),
  )
  const failed = await store
    .send("claude-work:a", "codex-work:c", "lost?", undefined, () =>
      Promise.reject(new Error("refused")),
    )
    .catch(() =>
      store["db"]
        .query<{ message_id: string }, []>("SELECT message_id FROM messages WHERE text = 'lost?'")
        .get()!,
    )
  for (const m of [asked, answered, unsure, failed]) store.recordRequest(m.message_id)
  await store.send("codex-work:b", "claude-work:a", "an answer", answered.message_id, deliver)
  const open = store.openRequests("claude-work:a", 0)
  expect(open.map((r) => r.message_id)).toEqual([asked.message_id, unsure.message_id])
  expect(open[0]).toMatchObject({ to: "codex-work:b" })
  store.closeRequest(unsure.message_id, "replied")
  expect(store.openRequests("codex-work:b", 0)).toEqual([])
  expect(store.claimRequests([asked.message_id])).toBe(true)
  expect(store.claimRequests([asked.message_id])).toBe(false)
  expect(store.openRequests("claude-work:a", 0)).toEqual([])
  // A server that died mid-reply loses its claim once it's stale
  expect(store.claimRequests([asked.message_id, "missing"])).toBe(false)
  expect(store.claimRequests([asked.message_id], Date.now() + 61_000)).toBe(true)
  store.closeRequest(asked.message_id, "replied")
  expect(store.claimRequests([asked.message_id])).toBe(false)
  store.close()
})

test("a stuck notice is held while the parent waits, and dropped once the result is in", async () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "nudge.sqlite"))
  const parent = "claude-work:parent"
  const child = "claude-work:child"
  const launch = (message_id: string) => {
    const l = {
      launch_id: crypto.randomUUID(),
      request_key: null,
      parent,
      child,
      agent: "claude" as const,
      profile: "claude-work",
      cwd: "/work",
      mux: "rex",
      pane_id: "s/b",
      location: "s:2",
      message_id,
      state: "ready" as const,
      capped: 1,
    }
    store.launchMessage(message_id, parent, child, "do the task", Date.now() + 60_000)
    store.launchStatus(message_id, "delivered")
    store.recordLaunch(l)
    return l
  }
  try {
    const once = launch(crypto.randomUUID())
    expect(store.launchNudged(once.launch_id)).toBe(true)
    expect(store.launchNudged(once.launch_id)).toBe(false)
    store.endWait(once.message_id, Date.now() + 60_000)
    const waited = launch(crypto.randomUUID())
    expect(store.awaiting(parent, child)).toBe(true)
    expect(store.awaiting(child, parent)).toBe(false)
    expect(store.awaiting(parent, child, Date.now() + 61_000)).toBe(false)
    store.endWait(waited.message_id, Date.now() + 60_000)
    expect(store.awaiting(parent, child)).toBe(false)
    // A reply to the launch, even one only offered to a wait, makes the notice stale
    await store.send(child, parent, "done", waited.message_id, async () => "handed")
    expect(store.launchNudged(waited.launch_id)).toBe(false)
    const claimed = launch(crypto.randomUUID())
    store.endWait(claimed.message_id, Date.now() + 60_000)
    expect(store.claimLaunch(claimed.launch_id)).toBe(true)
    expect(store.launchNudged(claimed.launch_id)).toBe(false)
  } finally {
    store.close()
  }
})
