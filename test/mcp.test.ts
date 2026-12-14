import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer as netServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createServer } from "~/mcp/command.ts"
import { codexConfig, codexConfigWithout, installCommand, uninstallCommand } from "~/mcp/install.ts"
import {
  addressed,
  agentLocation,
  deliverClaude,
  launchedBy,
  messageText,
  peer,
  sender,
  sendLimiter,
} from "~/mcp/send.ts"
import { MessageStore } from "~/mcp/store.ts"
import type { Thread } from "~/threads/thread.ts"

import { cleanup, record, rollout, setup } from "./chats.ts"

afterEach(cleanup)

test("Claude socket receives exactly the expected JSONL envelope", async () => {
  const { root } = setup()
  const path = join(root, "receiver.sock")
  let got = ""
  const received = Promise.withResolvers<void>()
  const server = netServer((socket) => {
    socket.on("data", (bytes) => {
      got += bytes
    })
    socket.on("end", () => received.resolve())
  })
  await new Promise<void>((resolve) => server.listen(path, resolve))
  try {
    await deliverClaude(path, "hello\nworld", "target-id")
    await received.promise
    expect(JSON.parse(got)).toEqual({
      type: "user",
      session_id: "target-id",
      message: { role: "user", content: "hello\nworld" },
    })
    expect(got.endsWith("\n")).toBe(true)
  } finally {
    server.close()
  }
  const error = await deliverClaude(join(root, "missing.sock"), "hello").catch((e: unknown) => e)
  expect(error).toBeInstanceOf(Error)
})

test("agent locations use tmux pane indexes and Rex window positions", () => {
  const live = {
    state: "idle" as const,
    paneId: "%17",
    windowId: "@2",
    windowIndex: 2,
    session: "senu",
  }
  expect(agentLocation({ ...live, paneIndex: 0 })).toBe("senu:2.0")
  expect(agentLocation({ ...live, paneIndex: 3 })).toBe("senu:2.3")
  expect(agentLocation(live)).toBe("senu:2")
})

test("message attribution and process-local send rate limit", () => {
  const from = {
    agent: "codex",
    profile: "codex-work",
    sessionId: "id",
    title: "fix pagination",
    cwd: "/api",
  } as Thread
  const tail = "\nDoes /users paginate?"
  expect(messageText(from, "Does /users paginate?", "q1")).toBe(
    `[senu] Question from Codex's thread "fix pagination" (codex-work:id), message q1. Your final message is the reply.${tail}`,
  )
  const cliQuestion = messageText(from, "Does /users paginate?", "q1", undefined, false, false)
  expect(cliQuestion).toContain("Message ID: q1\nReply to: codex-work:id")
  expect(cliQuestion).toContain("reply_to")
  expect(cliQuestion).not.toContain("Your final message is the reply")
  expect(messageText(from, "Does /users paginate?", "r1", "q0")).toBe(
    `[senu] Reply from Codex's thread "fix pagination" (codex-work:id), in reply to q0.${tail}`,
  )
  expect(messageText(from, "Does /users paginate?", "n1", undefined, true)).toBe(
    `[senu] Note from Codex's thread "fix pagination" (codex-work:id), which you launched; its result comes when it finishes.${tail}`,
  )
  let now = 0
  const take = sendLimiter(() => now)
  for (let i = 0; i < 10; i++) take()
  expect(take).toThrow("rate limit")
  now = 60_001
  expect(take).not.toThrow()
  // A slot given back, as by a launch that opened nothing, can be taken again
  const fresh = sendLimiter(() => now)
  for (let i = 0; i < 9; i++) fresh()
  fresh()()
  expect(fresh).not.toThrow()
  expect(fresh).toThrow("rate limit")
})

test("MCP client initializes, discovers tools, and receives an error for an unknown sender", async () => {
  const { config } = setup()
  const server = createServer(config)
  const client = new Client({ name: "test", version: "1" })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  try {
    expect(client.getInstructions()).toContain("the reply to a question whose header says so")
    expect(client.getInstructions()).toContain("Don't ask others to answer with send_message")
    const [first] = client.getInstructions()!.split("\n")
    expect(first!.length).toBeLessThan(250)
    expect(first).toContain("launch Claude or Codex sessions")
    expect(client.getInstructions()).toContain(
      "To get another Claude or Codex to do something, use launch_agent, not their CLI",
    )
    const { tools } = await client.listTools()
    expect(tools.find((t) => t.name === "launch_agent")?.description).toStartWith(
      "The way to get another Claude or Codex to do something: don't run their CLI",
    )
    expect(tools.find((t) => t.name === "send_message")?.description).toContain(
      "Set reply_to to a question's message ID only when its header has a Reply to line",
    )
    expect(tools.map((t) => t.name)).toEqual([
      "search_threads",
      "read_thread",
      "list_agents",
      "send_message",
      "launch_agent",
      "wait_for_reply",
    ])
    const result = await client.callTool({
      name: "send_message",
      arguments: { to: "claude-work:missing", message: "hello" },
    })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain("Cannot identify the sending session")
    // The text is message, as launch_agent's is
    const misnamed = await client.callTool({
      name: "send_message",
      arguments: { to: "claude-work:missing", text: "hello" },
    })
    expect(misnamed.isError).toBe(true)
    expect(JSON.stringify(misnamed.content)).toContain("received undefined at message")
    const search = await client.callTool({
      name: "search_threads",
      arguments: { query: "unique-fixture-query" },
    })
    expect(search.isError).toBeFalsy()
  } finally {
    await client.close()
    await server.close()
  }
})

test("CLI and stdio MCP run from another cwd with inherited profile restrictions", async () => {
  const { config, root, env } = setup()
  rollout(config, 0, "cli-session", [
    record("needle from CLI"),
    record("reply from CLI", "assistant"),
  ])
  rollout(config, 1, "work-session", [record("private work text")])
  rollout(config, 0, "other-session", [record("needle from CLI")])
  const dir = join(root, "senu")
  mkdirSync(dir)
  writeFileSync(
    join(dir, "config.toml"),
    config.profiles
      .map(
        (p) =>
          `[[profiles]]\nkind = ${JSON.stringify(p.kind)}\nname = ${JSON.stringify(p.name)}\nhome = ${JSON.stringify(p.home)}\n`,
      )
      .join("\n"),
  )
  const db = new Database(join(config.profiles[0]!.home, "state_5.sqlite"))
  db.exec(`
    CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT, name TEXT, title TEXT,
      updated_at_ms INTEGER, updated_at INTEGER, archived INTEGER, thread_source TEXT);
    INSERT INTO threads VALUES ('cli-session', '', '/fixture', NULL, 'needle from title', 1, 1, 0, 'user');
    INSERT INTO threads VALUES ('other-session', '', '/fixture', NULL, 'other caller', 1, 1, 0, 'user');
  `)
  db.close()
  const store = new MessageStore(join(root, "senu", "messages.sqlite"))
  let messageId: string
  try {
    const question = await store.send(
      "codex-personal:cli-session",
      "claude-work:peer",
      "question",
      undefined,
      async () => "delivered",
    )
    messageId = question.message_id
    await store.send(
      "claude-work:peer",
      "codex-personal:cli-session",
      "stored answer",
      messageId,
      async () => "delivered",
    )
  } finally {
    store.close()
  }
  const childEnv: Record<string, string> = {
    PATH: process.env.PATH!,
    XDG_CONFIG_HOME: root,
    XDG_STATE_HOME: root,
    CODEX_THREAD_ID: "cli-session",
    ...env,
  }
  const cli = join(import.meta.dir, "..", "src", "cli.ts")
  const run = Bun.spawnSync([process.execPath, cli, "search", "needle"], {
    cwd: tmpdir(),
    env: { ...childEnv, CODEX_THREAD_ID: "" },
  })
  expect(run.exitCode).toBe(0)
  expect(JSON.parse(run.stdout.toString()).hits[0].excerpt).toBe("needle from CLI")
  const locks = join(config.profiles[0]!.home, "thread-writer-locks")
  mkdirSync(locks)
  const lock = openSync(join(locks, "cli-session.lock"), "w")
  const client = new Client({ name: "stdio-test", version: "1" })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp"],
      cwd: tmpdir(),
      env: { ...childEnv, CODEX_THREAD_ID: "" },
      stderr: "pipe",
    }),
  )
  try {
    const wrongCaller = await client.callTool({
      name: "wait_for_reply",
      arguments: { message_id: messageId!, timeout_ms: 1 },
      _meta: { threadId: "other-session" },
    })
    expect(wrongCaller.isError).toBe(true)
    const viaMetadata = await client.callTool({
      name: "wait_for_reply",
      arguments: { message_id: messageId!, timeout_ms: 1 },
      _meta: { threadId: "cli-session", unrelated: true },
    })
    expect(viaMetadata.isError).toBeFalsy()
    expect(JSON.parse((viaMetadata.content as { text: string }[])[0]!.text)).toMatchObject({
      reply: { text: "stored answer" },
    })
    const metadataSearch = await client.callTool({
      name: "search_threads",
      arguments: { query: "needle", only: "threads" },
      _meta: { threadId: "other-session" },
    })
    expect(
      JSON.parse((metadataSearch.content as { text: string }[])[0]!.text).hits.map(
        (hit: { session: string }) => hit.session,
      ),
    ).toEqual(["cli-session"])
    for (const threadId of [42, "", "missing"]) {
      const invalid = await client.callTool({
        name: "wait_for_reply",
        arguments: { message_id: messageId!, timeout_ms: 1 },
        _meta: { threadId },
      })
      expect(invalid.isError).toBe(true)
    }
    const launch = await client.callTool({
      name: "launch_agent",
      arguments: { agent: "codex", message: "test", cwd: join(root, "absent") },
      _meta: { threadId: "other-session" },
    })
    expect(launch.isError).toBe(true)
    expect((launch.content as { text: string }[])[0]!.text).toContain("does not exist")
    const waited = await client.callTool({
      name: "wait_for_reply",
      arguments: { message_id: messageId!, timeout_ms: 1 },
    })
    expect(waited.isError).toBeFalsy()
    expect(JSON.parse((waited.content as { text: string }[])[0]!.text)).toMatchObject({
      timed_out: false,
      reply: { text: "stored answer" },
    })
    const path = join(root, "senu", "messages.sqlite")
    const peerStore = new MessageStore(path)
    const waits = new Database(path, { readonly: true })
    try {
      const asked = await peerStore.send(
        "codex-personal:cli-session",
        "claude-work:peer",
        "second question",
        undefined,
        async () => "delivered",
      )
      const waiting = client.callTool({
        name: "wait_for_reply",
        arguments: { message_id: asked.message_id, timeout_ms: 10_000 },
      })
      while (!waits.query("SELECT 1 FROM waits WHERE message_id = ?").get(asked.message_id))
        await Bun.sleep(10)
      let delivered = false
      const held = await peerStore.send(
        "claude-work:peer",
        "codex-personal:cli-session",
        "awaited answer",
        asked.message_id,
        async () => {
          delivered = true
          return "delivered"
        },
      )
      expect(held.delivery).toBe("returned to the waiting sender")
      expect(delivered).toBe(false)
      expect(JSON.parse(((await waiting).content as { text: string }[])[0]!.text)).toMatchObject({
        timed_out: false,
        reply: { text: "awaited answer" },
      })
    } finally {
      waits.close()
      peerStore.close()
    }
    const missing = await client.callTool({
      name: "wait_for_reply",
      arguments: { message_id: crypto.randomUUID(), timeout_ms: 1 },
    })
    expect(missing.isError).toBe(true)
    const result = await client.callTool({ name: "search_threads", arguments: { query: "needle" } })
    const content = result.content as { text: string }[]
    const hits = JSON.parse(content[0]!.text).hits
    expect(hits.map((hit: { session: string }) => hit.session)).toEqual(["other-session"])
    expect(hits[0].excerpt).toBe("needle from CLI")
    const excluded = await client.callTool({
      name: "search_threads",
      arguments: { query: "needle", excludeSession: ["other-session"] },
    })
    expect(JSON.parse((excluded.content as { text: string }[])[0]!.text).hits).toEqual([])
    const titles = await client.callTool({
      name: "search_threads",
      arguments: { query: "needle", only: "threads" },
    })
    expect(JSON.parse((titles.content as { text: string }[])[0]!.text).hits).toEqual([])
    const read = await client.callTool({
      name: "read_thread",
      arguments: { session: "cli-session", line: 1, before: 0, after: 1 },
    })
    expect(read.isError).toBeFalsy()
    const thread = JSON.parse((read.content as { text: string }[])[0]!.text)
    expect(thread.turns.map((t: { text: string }) => t.text)).toEqual([
      "needle from CLI",
      "reply from CLI",
    ])
    expect(thread.omitted).toBe(0)
    const narrowed = await client.callTool({
      name: "read_thread",
      arguments: { session: "cli-session", profile: ["work"] },
    })
    expect(narrowed.isError).toBe(true)
    const contextWithoutLine = await client.callTool({
      name: "read_thread",
      arguments: { session: "cli-session", before: 1 },
    })
    expect(contextWithoutLine.isError).toBe(true)
    const invalid = await client.callTool({
      name: "search_threads",
      arguments: { query: "needle", limit: 101 },
    })
    expect(invalid.isError).toBe(true)
  } finally {
    await client.close()
    closeSync(lock)
  }
})

test("Codex MCP identifies one user thread owned by its parent and refuses ambiguity", async () => {
  const { config, env } = setup()
  const profile = config.profiles[0]!
  const dir = join(profile.home, "thread-writer-locks")
  mkdirSync(dir)
  const ids = ["caller", "guardian", "other-user"]
  const paths = ids.map((id) => join(dir, id + ".lock"))
  for (const path of paths) writeFileSync(path, "")
  const db = new Database(join(profile.home, "state_5.sqlite"))
  db.run(
    "CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT, name TEXT, title TEXT, updated_at_ms INTEGER, updated_at INTEGER, archived INTEGER, thread_source TEXT)",
  )
  db.run(
    "INSERT INTO threads VALUES ('caller', '', '/fixture', NULL, 'Caller', 1, 1, 0, 'user'), ('guardian', '', '/fixture', NULL, 'Review', 1, 1, 0, 'guardian_review')",
  )
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      'for (const path of process.argv.slice(1)) require("node:fs").openSync(path,"r"); console.log("ready"); setInterval(()=>{},1000)',
      ...paths,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  try {
    await child.stdout.getReader().read()
    expect((await sender(config, env, child.pid)).sessionId).toBe("caller")
    const restrictedError = await sender(config, {}, child.pid).catch((e: unknown) => e)
    expect(restrictedError).toBeInstanceOf(Error)
    db.run(
      "INSERT INTO threads VALUES ('other-user', '', '/fixture', NULL, 'Other', 1, 1, 0, 'user')",
    )
    const ambiguousError = await sender(config, env, child.pid).catch((e: unknown) => e)
    expect(ambiguousError).toBeInstanceOf(Error)
    expect((await sender(config, env, child.pid, "caller")).sessionId).toBe("caller")
    expect(
      (await sender(config, { ...env, CODEX_THREAD_ID: "caller" }, child.pid, "other-user"))
        .sessionId,
    ).toBe("other-user")
    const missing = await sender(config, env, child.pid, "missing").catch((e: unknown) => e)
    expect(String(missing)).toContain("Cannot identify")
    const hidden = await sender(config, {}, child.pid, "caller").catch((e: unknown) => e)
    expect(String(hidden)).toContain("Cannot identify")
  } finally {
    child.kill()
    await child.exited
    db.close()
  }
})

test("mcp install rewrites only senu's Codex tables and skips missing profiles", async () => {
  const { config } = setup()
  const path = join(config.profiles[0]!.home, "config.toml")
  writeFileSync(
    path,
    [
      'model = "x"',
      "",
      "[mcp_servers.senu]",
      'command = "/old/senu"',
      "",
      "[mcp_servers.senu.env]",
      'CODEX_HOME = "/old"',
      "",
      "[mcp_servers.other]",
      'command = "other"',
      "",
    ].join("\n"),
  )
  rmSync(config.profiles[1]!.home, { recursive: true })
  config.profiles.pop()
  const binaries = { claude: null, codex: "/bin/codex" }
  expect(await installCommand(config, ["/new/senu"], binaries)).toBe(0)
  const parsed = Bun.TOML.parse(readFileSync(path, "utf8")) as {
    model: string
    mcp_servers: Record<string, unknown>
  }
  expect(parsed.model).toBe("x")
  expect(parsed.mcp_servers).toEqual({
    other: { command: "other" },
    senu: {
      command: "/new/senu",
      args: ["mcp"],
      env_vars: [
        "TMUX",
        "REX_BLOCK",
        "REX_SERVER",
        "REX_BIN_DIR",
        "WSL_DISTRO_NAME",
        "WSL_INTEROP",
      ],
      env: { CODEX_HOME: config.profiles[0]!.home },
    },
  })
  expect(codexConfig("", ["bun", "/src/cli.ts"], "/h")).toContain('args = ["/src/cli.ts","mcp"]')
  for (const earlier of [
    '[mcp_servers]\nsenu = { command = "/old" }\nother = { command = "other" }\n',
    '[mcp_servers."senu"]\ncommand = "/old"\n\n[mcp_servers."senu".env]\nCODEX_HOME = "/old"\n',
    'mcp_servers.senu.command = "/old"\nmodel = "x"\n',
    '[mcp_servers.senu]\ncommand = "/old"\n\n  [mcp_servers.other]\n  command = "other"\n',
  ]) {
    const servers = (
      Bun.TOML.parse(codexConfig(earlier, ["/new/senu"], "/h")) as {
        mcp_servers: Record<string, { command: string }>
      }
    ).mcp_servers
    expect(servers.senu!.command).toBe("/new/senu")
    expect(Object.keys(servers).filter((name) => name !== "other")).toEqual(["senu"])
  }
  expect(() =>
    codexConfig('mcp_servers = { senu = { command = "/old" } }\n', ["/s"], "/h"),
  ).toThrow("remove it and retry")
  expect(() =>
    codexConfig('notes = """\nmcp_servers.senu.command = "/old"\n"""\n', ["/s"], "/h"),
  ).toThrow("remove it and retry")
  const before = readFileSync(path, "utf8")
  expect(await installCommand(config, ["/newer/senu"], { claude: null, codex: null })).toBe(0)
  expect(readFileSync(path, "utf8")).toBe(before)
})

test("mcp uninstall removes only senu's Codex tables and leaves configs without it alone", async () => {
  const { config } = setup()
  const path = join(config.profiles[0]!.home, "config.toml")
  const rest = 'model = "x"\n\n[mcp_servers.other]\ncommand = "other"\n'
  writeFileSync(path, rest)
  config.profiles = [config.profiles[0]!]
  const binaries = { claude: null, codex: "/bin/codex" }
  expect(await installCommand(config, ["/new/senu"], binaries)).toBe(0)
  expect(await uninstallCommand(config, binaries)).toBe(0)
  expect(Bun.TOML.parse(readFileSync(path, "utf8"))).toEqual(Bun.TOML.parse(rest))
  const after = readFileSync(path, "utf8")
  expect(await uninstallCommand(config, binaries)).toBe(0)
  expect(readFileSync(path, "utf8")).toBe(after)
  expect(codexConfigWithout('mcp_servers.senu.command = "/old"\n')).toBe("")
  expect(codexConfigWithout('[mcp_servers]\nsenu = { command = "/old" }\n')).toBe("[mcp_servers]\n")
  expect(() => codexConfigWithout('mcp_servers = { senu = { command = "/old" } }\n')).toThrow(
    "remove it by hand",
  )
})

test("mcp uninstall removes Claude's entry and tells a missing one from a failure", async () => {
  const { config, root } = setup()
  const log = join(root, "claude.log")
  const fake = join(root, "claude")
  writeFileSync(fake, `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\n`)
  chmodSync(fake, 0o755)
  config.profiles = [config.profiles[2]!]
  expect(await uninstallCommand(config, { claude: fake, codex: null })).toBe(0)
  expect(readFileSync(log, "utf8").trim()).toBe("mcp remove --scope user senu")
  writeFileSync(fake, "#!/bin/sh\necho 'No MCP server named \"senu\" in user scope' >&2\nexit 1\n")
  expect(await uninstallCommand(config, { claude: fake, codex: null })).toBe(0)
  writeFileSync(fake, "#!/bin/sh\necho permission denied >&2\nexit 1\n")
  expect(await uninstallCommand(config, { claude: fake, codex: null })).toBe(1)
})

test("a session's announced Senu version replaces its earlier one", () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "senu", "messages.sqlite"))
  try {
    store.announce("codex-work:a", "0.4.4")
    store.announce("claude-work:b", "0.5.0")
    store.announce("codex-work:a", "0.5.0")
    expect(store.versions()).toEqual(
      new Map([
        ["codex-work:a", "0.5.0"],
        ["claude-work:b", "0.5.0"],
      ]),
    )
  } finally {
    store.close()
  }
})

test("mcp install re-registers Claude through its CLI under the profile's config dir", async () => {
  const { config, root } = setup()
  const log = join(root, "claude.log")
  const fake = join(root, "claude")
  writeFileSync(fake, `#!/bin/sh\necho "$CLAUDE_CONFIG_DIR $*" >> ${JSON.stringify(log)}\n`)
  chmodSync(fake, 0o755)
  config.profiles = [config.profiles[2]!]
  const home = config.profiles[0]!.home
  expect(await installCommand(config, ["/new/senu"], { claude: fake, codex: null })).toBe(0)
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
    `${home} mcp remove --scope user senu`,
    `${home} mcp add --scope user senu -- /new/senu mcp`,
  ])
  writeFileSync(fake, "#!/bin/sh\necho no such scope >&2\nexit 1\n")
  expect(await installCommand(config, ["/new/senu"], { claude: fake, codex: null })).toBe(1)
})

test("list_agents shows how long ago each peer's transcript last changed", () => {
  const thread: Thread = {
    sessionId: "id",
    agent: "codex",
    profile: "codex-work",
    home: "/h",
    title: "fix pagination",
    cwd: "/repo",
    updatedMs: 1_000,
    transcript: "/t",
  }
  const live = {
    state: "done" as const,
    paneId: "%1",
    windowId: "@1",
    windowIndex: 2,
    session: "s",
  }
  const entry = { thread, agent: thread.agent, title: thread.title, cwd: thread.cwd, live }
  expect(peer({ ...entry, updatedMs: 1_000 }, 91_400)).toMatchObject({
    to: "codex-work:id",
    state: "done",
    idle_s: 90,
    location: "s:2",
  })
  // A clock behind the transcript's write isn't a negative idle time
  expect(peer({ ...entry, updatedMs: 5_000 }, 1_000).idle_s).toBe(0)
})

test("a launched session's unanswering, unwaited message to its parent is a progress note", () => {
  const launch = { parent: "codex-work:parent", capped: 0 }
  expect(addressed(launch, undefined, undefined, undefined)).toEqual({
    to: "codex-work:parent",
    note: true,
  })
  expect(addressed(launch, "codex-work:parent", undefined, undefined).note).toBe(true)
  expect(addressed(launch, "codex-work:parent", "task", undefined).note).toBe(false)
  expect(addressed(launch, undefined, undefined, 5000).note).toBe(false)
  expect(addressed(launch, "claude-work:peer", undefined, undefined).note).toBe(false)
  expect(addressed(undefined, "claude-work:peer", undefined, undefined).note).toBe(false)
  expect(() => addressed(undefined, undefined, undefined, undefined)).toThrow("Give a to address")
})

test("a capped launched session can message only its parent", () => {
  const launch = { parent: "codex-work:parent", capped: 1 }
  expect(addressed(launch, undefined, undefined, undefined).to).toBe("codex-work:parent")
  expect(addressed(launch, "codex-work:parent", "task", 5000).to).toBe("codex-work:parent")
  for (const replyTo of [undefined, "m1"])
    expect(() => addressed(launch, "claude-work:peer", replyTo, undefined)).toThrow(
      "can message only the session that launched it, codex-work:parent",
    )
  expect(addressed({ ...launch, capped: 0 }, "claude-work:peer", undefined, undefined).to).toBe(
    "claude-work:peer",
  )
})

test("a capped launched session can message the agents it launched, and no one else", () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "senu", "messages.sqlite"))
  const row = {
    request_key: null,
    agent: "claude" as const,
    profile: "claude-work",
    cwd: root,
    mux: "tmux",
    pane_id: "%9",
    location: "s:1",
    message_id: null,
    state: "ready" as const,
    capped: 1,
  }
  // top launched me; I launched child and a codex whose thread isn't known yet; my sibling
  // launched its own; child launched grandchild
  for (const [id, parent, child] of [
    ["l1", "codex-work:top", "claude-work:me"],
    ["l2", "codex-work:top", "claude-work:sibling"],
    ["l3", "claude-work:me", "claude-work:child"],
    ["l4", "claude-work:child", "claude-work:grandchild"],
    ["l5", "claude-work:sibling", "claude-work:nephew"],
    ["l6", "claude-work:me", null],
  ] as const)
    store.recordLaunch({ ...row, launch_id: id, parent, child })
  try {
    const launch = { parent: "codex-work:top", capped: 1 }
    const mine = (to: string) => launchedBy(store, "claude-work:me", to)
    expect(addressed(launch, "claude-work:child", undefined, 5000, mine)).toEqual({
      to: "claude-work:child",
      note: false,
    })
    expect(addressed(launch, "claude-work:child", "m1", undefined, mine)).toEqual({
      to: "claude-work:child",
      note: false,
    })
    expect(addressed(launch, undefined, undefined, undefined, mine).to).toBe("codex-work:top")
    for (const to of [
      "claude-work:sibling",
      "claude-work:grandchild",
      "claude-work:nephew",
      "claude-work:peer",
    ])
      for (const replyTo of [undefined, "m1"])
        expect(() => addressed(launch, to, replyTo, 5000, mine)).toThrow(
          "can message only the session that launched it, codex-work:top, and the agents it launched",
        )
    // The launch with no child yet matches no address
    for (const to of ["", "null", "undefined"]) expect(mine(to)).toBe(false)
    expect(launchedBy(store, "claude-work:me", "claude-work:child")).toBe(true)
    expect(launchedBy(store, "codex-work:top", "claude-work:child")).toBe(false)
  } finally {
    store.close()
  }
})
