import { afterEach, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"

import {
  awaitResult,
  callerPane,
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
import { launchedPanes, MessageStore } from "~/mcp/store.ts"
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
    "--allowed-tools",
    "mcp__senu__send_message",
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
  expect(launchFooter(from as Thread)).toBe(`\n\n[senu] From Codex's thread "fix pagination"`)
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

test("a caller sharing its title with other windows launches when they share a session", () => {
  const live = (paneId: string, session: string, windowIndex: number) => ({
    state: "idle" as const,
    paneId,
    windowId: `@${windowIndex}`,
    windowIndex,
    session,
  })
  const placed = live("%9", "work", 9)
  expect(callerPane(placed, [], "Count TODOs", "rex")).toBe(placed)
  const shared = [live("%1", "senu", 1), live("%5", "senu", 5)]
  expect(callerPane(undefined, shared, "Count TODOs", "rex")).toBe(shared[0]!)
  expect(() =>
    callerPane(undefined, [shared[0]!, live("%2", "other", 2)], "Count TODOs", "rex"),
  ).toThrow(
    `Can't tell which rex window runs the caller: senu:1, other:2 all show its title "Count TODOs"`,
  )
  expect(() => callerPane(undefined, [], "Count TODOs", "rex")).toThrow(
    "Launching needs the caller to run in a rex pane",
  )
})

test("Rex sessions that share a label are still different sessions", () => {
  const tab = (paneId: string, windowIndex: number) => ({
    state: "idle" as const,
    paneId,
    windowId: `w${windowIndex}`,
    windowIndex,
    session: "senu",
  })
  const same = [tab("session:1/block:a", 1), tab("session:1/block:b", 2)]
  expect(callerPane(undefined, same, "Count TODOs", "rex")).toBe(same[0]!)
  const apart = [tab("session:1/block:a", 1), tab("session:2/block:c", 1)]
  expect(() => callerPane(undefined, apart, "Count TODOs", "rex")).toThrow("Can't tell")
})

test("rex run flags go before the command", () => {
  const args = rexRunArgs({ argv: ["codex"], cwd: "/c", env: {} }, "s", ["--focus=false"], {})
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

test.each(["open", "exited"])(
  "a retry after restart neither reopens an unresolved %s launch nor adopts its pane's replacement",
  async (state) => {
    const { root, config, env } = setup()
    const key = "claude-work:parent retry-starting-codex"
    const script = `
    const { mock } = await import("bun:test");
    const replacement = {
      thread: { agent: "codex", profile: "codex-work", sessionId: "replacement" },
      live: { paneId: "%42", session: "senu", windowIndex: 7 },
    };
    mock.module(process.argv[6], () => ({
      listEntries: async () => ({ entries: [replacement] }),
    }));
    mock.module(process.argv[7], () => ({ mux: () => ({
      name: "tmux",
      exited: async () => { throw new Error("must not inspect a reused pane"); },
      screen: async () => { throw new Error("must not inspect a reused pane"); },
    }) }));
    const { MessageStore } = await import(process.argv[1]);
    const { awaitReady, remember, restoreLaunch } = await import(process.argv[2]);
    const { sweep } = await import(process.argv[8]);
    const config = JSON.parse(process.argv[3]);
    const key = process.argv[4];
    if (process.argv[5] === "record") {
      const store = new MessageStore();
      try {
        store.recordLaunch({
          launch_id: "starting", request_key: key, parent: "claude-work:parent",
          child: null, agent: "codex", profile: "codex-work", cwd: "/project",
          mux: "tmux", pane_id: "%42", location: "senu:7", message_id: null,
          state: process.argv[9], capped: 1,
        });
      } finally { store.close(); }
    } else {
      const restored = await remember(new Map(), key, async () =>
        restoreLaunch(config, key) ?? (() => { throw new Error("would open another window"); })()
      );
      const ready = await awaitReady(restored, 0);
      const watching = await sweep(config,
        { profile: "claude-work", sessionId: "parent" }, new Map());
      const store = new MessageStore();
      try {
        console.log(JSON.stringify({
          id: restored.launch_id, ready, watching, child: store.launchFor(key).child,
        }));
      } finally { store.close(); }
    }
  `
    const run = (mode: string) =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          script,
          join(import.meta.dir, "../../src/mcp/store.ts"),
          join(import.meta.dir, "../../src/mcp/launch.ts"),
          JSON.stringify(config),
          key,
          mode,
          join(import.meta.dir, "../../src/threads/entries.ts"),
          join(import.meta.dir, "../../src/threads/live/mux.ts"),
          join(import.meta.dir, "../../src/mcp/children.ts"),
          state,
        ],
        {
          env: { ...process.env, ...env, XDG_STATE_HOME: root, TMUX: "test" },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
    const first = run("record")
    expect(await first.exited).toBe(0)
    const restarted = run("restore")
    const output = await new Response(restarted.stdout).text()
    const error = await new Response(restarted.stderr).text()
    expect({ exitCode: await restarted.exited, error }).toEqual({ exitCode: 0, error: "" })
    const result = JSON.parse(output)
    expect(result).toMatchObject({
      id: "starting",
      ready: { ready: false, location: "senu:7" },
      watching: false,
      child: null,
    })
    expect(result.ready.to).toBeUndefined()
    if (state === "exited") {
      expect(result.ready.exited).toBe(true)
      expect(result.ready.reason).toContain("launching again with a new request_id")
    } else {
      expect(result.ready.exited).toBeUndefined()
      expect(result.ready.reason).toContain("cannot be identified safely")
    }
  },
)

/** Runs `body` in a fresh Bun with openLaunch's caller lookups and window faked: `spawned`
 * counts windows opened, and `opened(kill)` decides whether recording the opened window fails. */
async function withOpenLaunch(
  body: string,
  failOpened: boolean,
  killable: boolean,
  unplaced = false,
) {
  const { root, config, env } = setup()
  const transcript = join(root, "parent.jsonl")
  writeFileSync(transcript, JSON.stringify({ type: "permission-mode", permissionMode: "default" }))
  const script = `
    const { mock } = await import("bun:test");
    const [store, launch, entries, muxPath, codex] = process.argv.slice(1, 6);
    const config = JSON.parse(process.argv[6]);
    const from = {
      agent: "claude", profile: "claude-work", sessionId: "parent", title: "parent",
      cwd: process.argv[7], home: config.profiles[2].home, transcript: process.argv[8],
    };
    const failOpened = process.argv[9] === "true";
    const killable = process.argv[10] === "true";
    const unplaced = process.argv[11] === "true";
    const stores = await import(store);
    mock.module(store, () => ({ ...stores, MessageStore: class extends stores.MessageStore {
      launchOpened(...args) {
        if (failOpened) throw new Error("disk full");
        return super.launchOpened(...args);
      }
    } }));
    const real = await import(codex);
    let rootReads = 0;
    let rolloutReads = 0;
    mock.module(codex, () => ({ ...real,
      prepareCodex: async () => { throw new real.CodexDaemonUnavailable("no daemon"); },
      codexWorkspaceRoots: async () => (rootReads++, []),
    }));
    const realPolicy = await import(process.argv[12]);
    mock.module(process.argv[12], () => ({ ...realPolicy,
      codexPolicy: () => ({ default_permissions: ":danger-full-access" }),
      readRollout: async () => (rolloutReads++, ""),
    }));
    mock.module(entries, () => ({ listEntries: async () => ({
      entries: ["claude", "codex"].map((agent) => ({
        thread: { agent, profile: agent + "-work", sessionId: "parent" },
        live: { paneId: "%1", session: "senu", windowIndex: 1 },
      })),
      sharedTitle: new Map(),
    }) }));
    let spawned = 0, killed = 0;
    mock.module(muxPath, () => ({ mux: () => ({
      name: "tmux",
      spawn: async () => (++spawned, unplaced
        ? { paneId: "", location: "" } : { paneId: "%9", location: "senu:" + spawned }),
      kill: async () => { killed++; return killable; },
      exited: async () => false,
      screen: async () => "",
    }) }));
    const { openLaunch, restoreLaunch } = await import(launch);
    const { MessageStore } = stores;
    const input = { agent: "codex", message: "go" };
    const outcome = (p) => p.then((v) => ({ ok: v }), (e) => ({ error: String(e) }));
    ${body}
  `
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      script,
      join(import.meta.dir, "../../src/mcp/store.ts"),
      join(import.meta.dir, "../../src/mcp/launch.ts"),
      join(import.meta.dir, "../../src/threads/entries.ts"),
      join(import.meta.dir, "../../src/threads/live/mux.ts"),
      join(import.meta.dir, "../../src/mcp/codex.ts"),
      JSON.stringify(config),
      root,
      transcript,
      String(failOpened),
      String(killable),
      String(unplaced),
      join(import.meta.dir, "../../src/mcp/codex-policy.ts"),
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
  return JSON.parse(out)
}

test("a launch is recorded before its window opens, so a request_id never opens two", async () => {
  const result = await withOpenLaunch(
    `
    const key = "claude-work:parent once";
    const first = await openLaunch(config, input, from, key, undefined);
    const db = new MessageStore();
    const row = db.launchFor(key);
    // Another server that missed the first one still can't open a second window
    const second = await outcome(openLaunch(config, input, from, key, undefined));
    // One whose profile is no longer allowed is an error, not a fresh launch
    const narrowed = { ...config, profiles: config.profiles.slice(0, 1) };
    const unchecked = await outcome(Promise.resolve().then(() => restoreLaunch(narrowed, key)));
    db.close();
    console.log(JSON.stringify({ first: first.unrecorded, row, second, unchecked, spawned }));
  `,
    false,
    true,
  )
  expect(result.first).toBeUndefined()
  expect(result.row).toMatchObject({ state: "open", pane_id: "%9", location: "senu:1", capped: 1 })
  expect(result.second.error).toContain("already launching or launched")
  expect(result.unchecked.error).toContain("Use a new request_id")
  expect(result.spawned).toBe(1)
})

test("a launch whose window can't be recorded is closed, or reported when it won't close", async () => {
  const body = `
    const key = "claude-work:parent unrecorded";
    const result = await outcome(openLaunch(config, input, from, key, undefined));
    const db = new MessageStore();
    const row = db.launchFor(key);
    db.close();
    console.log(JSON.stringify({ result, row, killed }));
  `
  const closed = await withOpenLaunch(body, true, true)
  expect(closed.result.error).toContain("closed it again")
  expect(closed.row).toBeNull()
  expect(closed.killed).toBe(1)
  const left = await withOpenLaunch(body, true, false)
  expect(left.result.ok.unrecorded).toContain("close it at location")
  // Still recorded as capped, so a child that gets its address is held to its caller
  expect(left.row).toMatchObject({ state: "opening", capped: 1 })
})

test("a window opened where the multiplexer didn't say is reported, never an error", async () => {
  const result = await withOpenLaunch(
    `
    const key = "claude-work:parent unplaced";
    const { awaitReady } = await import(launch);
    const started = await openLaunch(config, input, from, key, undefined);
    const ready = await awaitReady(started, 0);
    const db = new MessageStore();
    const row = db.launchFor(key);
    db.close();
    console.log(JSON.stringify({ ready, row, killed, spawned }));
  `,
    false,
    true,
    true,
  )
  expect(result.ready.ready).toBe(false)
  expect(result.ready.warning).toContain("didn't say which")
  expect(result.ready.location).toBeUndefined()
  expect(result).toMatchObject({ killed: 0, spawned: 1 })
  // Held to its caller by its record, which a retry finds instead of opening another
  expect(result.row).toMatchObject({ state: "opening", capped: 1 })
})

test("a Codex launching Codex reads its workspace roots + rollout once", async () => {
  const result = await withOpenLaunch(
    `
    const caller = { ...from, agent: "codex", profile: "codex-work" };
    const failed = await outcome(openLaunch(config, input, caller, undefined, undefined));
    console.log(JSON.stringify({ failed, rootReads, rolloutReads }));
  `,
    false,
    true,
  )
  // Only the shared daemon can hold a Codex caller's policy
  expect(result.failed.error).toContain("no daemon")
  expect(result.rootReads).toBe(1)
  expect(result.rolloutReads).toBe(1)
})

test("a launch still opening is capped but never watched or judged by its empty pane", () => {
  const { root } = setup()
  const store = new MessageStore(join(root, "messages.sqlite"))
  try {
    store.recordLaunch({
      launch_id: "l1",
      request_key: "k",
      parent: "claude-work:parent",
      child: "claude-work:child",
      agent: "claude",
      profile: "claude-work",
      cwd: "/p",
      mux: "tmux",
      pane_id: "",
      location: "",
      message_id: null,
      state: "opening",
      capped: 1,
    })
    expect(store.launchOf("claude-work:child")?.capped).toBe(1)
    store.launchUpdate("l1", "exited")
    expect(store.launchFor("k")?.state).toBe("opening")
    expect(launchedPanes(join(root, "messages.sqlite")).size).toBe(0)
    store.launchOpened("l1", "%3", "senu:3")
    expect(store.launchFor("k")).toMatchObject({ state: "open", pane_id: "%3" })
    expect(() => store.launchOpened("l1", "%3", "senu:3")).toThrow("not opening")
    store.dropLaunch("l1")
    expect(store.launchFor("k")).not.toBeNull()
  } finally {
    store.close()
  }
})

test("a launch that exits before it's ready is reported once, by launch_agent", async () => {
  const { root, config, env } = setup()
  const script = `
    const { mock } = await import("bun:test");
    const [store, launch, entries, muxPath, children] = process.argv.slice(1, 6);
    const config = JSON.parse(process.argv[6]);
    mock.module(entries, () => ({ listEntries: async () => ({ entries: [] }) }));
    const host = { name: "tmux", exited: async () => true, screen: async () => "boom" };
    mock.module(muxPath, () => ({ mux: () => host }));
    const { MessageStore } = await import(store);
    const { awaitReady } = await import(launch);
    const { sweep } = await import(children);
    const db = new MessageStore();
    db.recordLaunch({
      launch_id: "l1", request_key: null, parent: "claude-work:parent",
      child: "claude-work:child", agent: "claude", profile: "claude-work", cwd: "/p",
      mux: "tmux", pane_id: "%9", location: "senu:9", message_id: null, state: "open", capped: 1,
    });
    const ready = await awaitReady({
      launch_id: "l1", host, profile: config.profiles[2], opened: { paneId: "%9", location: "senu:9" },
      to: "claude-work:child", reached: false, message_id: undefined,
      shown: { agent: "claude", profile: "claude-work", cwd: "/p", mux: "tmux" },
    }, 0);
    const owed = await sweep(config, { agent: "claude", profile: "claude-work", sessionId: "parent" },
      new Map());
    console.log(JSON.stringify({ exited: ready.exited, owed, result: db.launchesBy("claude-work:parent")[0].result }));
    db.close();
  `
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      script,
      join(import.meta.dir, "../../src/mcp/store.ts"),
      join(import.meta.dir, "../../src/mcp/launch.ts"),
      join(import.meta.dir, "../../src/threads/entries.ts"),
      join(import.meta.dir, "../../src/threads/live/mux.ts"),
      join(import.meta.dir, "../../src/mcp/children.ts"),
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
  expect(JSON.parse(out)).toEqual({ exited: true, owed: false, result: "reported" })
})

test("an exited launch is reported once: as exiting before it was ready, or as having run", async () => {
  const { root, config, env } = setup()
  const script = `
    const { mock } = await import("bun:test");
    const [store, launch, entries, muxPath, children] = process.argv.slice(1, 6);
    const config = JSON.parse(process.argv[6]);
    mock.module(entries, () => ({ listEntries: async () => ({ entries: [] }) }));
    const host = { name: "tmux", exited: async () => true, screen: async () => "boom" };
    mock.module(muxPath, () => ({ mux: () => host }));
    const { MessageStore } = await import(store);
    const { awaitReady, restoreLaunch } = await import(launch);
    const { sweep } = await import(children);
    const db = new MessageStore();
    const parent = "claude-work:parent";
    const shown = { agent: "claude", profile: "claude-work", cwd: "/p", mux: "tmux" };
    const record = (id, state) => db.recordLaunch({
      launch_id: id, request_key: parent + " " + id, parent, child: "claude-work:" + id,
      agent: "claude", profile: "claude-work", cwd: "/p", mux: "tmux", pane_id: "%" + id,
      location: "senu:" + id, message_id: "m-" + id, state, capped: 1,
    });
    const started = (id, reached) => ({
      launch_id: id, host, profile: config.profiles[2],
      opened: { paneId: "%" + id, location: "senu:" + id }, to: "claude-work:" + id, reached,
      message_id: "m-" + id, shown,
    });
    const brief = (r) => ({ exited: r.exited, ran: r.reason.includes("ran and has exited"),
      screen: r.screen, to: r.to });
    const result = (id) => db.launchFor(parent + " " + id).result;
    const out = {};
    // Ready, did its work and exited: a retry, then one after a restart
    record("done", "ready");
    const done = started("done", true);
    out.retry = brief(await awaitReady(done, 0));
    out.restored = brief(await awaitReady(restoreLaunch(config, parent + " done"), 0));
    out.doneResult = result("done");
    // Exited before it was ready: reported by launch_agent, the same way on every retry
    record("early", "open");
    const early = started("early", false);
    out.early = [brief(await awaitReady(early, 0)), brief(await awaitReady(early, 0))];
    out.earlyRestored = brief(await awaitReady(restoreLaunch(config, parent + " early"), 0));
    out.earlyResult = result("early");
    // Exited so fast that the result watch claimed its report first
    record("fast", "open");
    await sweep(config, { agent: "claude", profile: "claude-work", sessionId: "parent",
      home: config.profiles[2].home }, new Map());
    out.fastClaimed = result("fast");
    out.fast = brief(await awaitReady(started("fast", false), 0));
    out.fastResult = result("fast");
    db.close();
    console.log(JSON.stringify(out));
  `
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      script,
      join(import.meta.dir, "../../src/mcp/store.ts"),
      join(import.meta.dir, "../../src/mcp/launch.ts"),
      join(import.meta.dir, "../../src/threads/entries.ts"),
      join(import.meta.dir, "../../src/threads/live/mux.ts"),
      join(import.meta.dir, "../../src/mcp/children.ts"),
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
  const ran = { exited: true, ran: true, to: expect.any(String) }
  const early = { exited: true, ran: false, screen: "boom" }
  const result = JSON.parse(out)
  expect(result).toMatchObject({
    retry: ran,
    restored: ran,
    doneResult: null,
    early: [early, early],
    earlyRestored: early,
    earlyResult: "reported",
    fast: ran,
  })
  // The watch's report stands, whether or not it reached the parent
  expect(result.fastClaimed).not.toBeNull()
  expect(result.fastResult).toBe(result.fastClaimed)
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
    "--allowed-tools",
    "mcp__senu__send_message",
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
  const workspace = { default_permissions: ":workspace", approval_policy: "on-request" }
  expect(claudeModeUnder(() => ({ ...workspace, approvals_reviewer: "user" }))).toBe("acceptEdits")
  expect(claudeModeUnder(() => ({ ...workspace, approvals_reviewer: "auto_review" }))).toBe("auto")
  // An untrusted caller asks before every edit and command, as manual does
  const untrusted = { approval_policy: "untrusted", approvals_reviewer: "auto_review" }
  expect(claudeModeUnder(() => ({ ...workspace, ...untrusted }))).toBe("manual")
  expect(claudeModeUnder(() => ({ default_permissions: ":read-only", ...untrusted }))).toBe("plan")
  // Never asking means nobody reviews the caller's commands; that isn't automatic review
  expect(
    claudeModeUnder(() => ({
      ...workspace,
      approval_policy: "never",
      approvals_reviewer: "auto_review",
    })),
  ).toBe("acceptEdits")
  expect(
    claudeModeUnder(() => ({
      default_permissions: ":read-only",
      approvals_reviewer: "auto_review",
    })),
  ).toBe("plan")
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

const parent = "claude-work:parent"
const child = "claude-work:child"
const ready = { ready: true, to: child }

/** A launch whose caller asked to wait for its result until `until`. */
function launched(until: number) {
  const { root } = setup()
  const path = join(root, "launch-wait.sqlite")
  const store = new MessageStore(path)
  const id = crypto.randomUUID()
  store.launchMessage(id, parent, child, "do the task", until)
  store.launchStatus(id, "delivered")
  return { store, childStore: new MessageStore(path), id }
}

test("a launch's wait returns its result, which is then not delivered as a message", async () => {
  const deadline = Date.now() + 5_000
  const { store, childStore, id } = launched(deadline)
  try {
    const delivered: string[] = []
    const result = childStore.send(child, parent, "done", id, async (m) => {
      delivered.push(m)
      return "handed"
    })
    // The wait starts after the result was sent, while the launch still held it
    await Bun.sleep(100)
    const waited = await awaitResult(store, ready, id, parent, ["claude-work"], deadline)
    expect(waited).toMatchObject({ ready: true, to: child, timed_out: false })
    expect(waited.reply).toMatchObject({ from: child, text: "done" })
    expect((await result).delivery).toBe("returned to the waiting sender")
    expect(delivered).toEqual([])
  } finally {
    store.close()
    childStore.close()
  }
})

test("a launch's wait times out without a result, which then arrives as a message", async () => {
  const deadline = Date.now() + 50
  const { store, childStore, id } = launched(deadline)
  try {
    const waited = await awaitResult(store, ready, id, parent, ["claude-work"], deadline)
    expect(waited).toEqual({ ...ready, timed_out: true })
    const sent = await childStore.send(child, parent, "done", id, async () => "handed", {
      claimWindowMs: 0,
    })
    expect(sent.delivery).toBe("handed")
  } finally {
    store.close()
    childStore.close()
  }
})

test("a launch that isn't ready returns at once and releases the result it held", async () => {
  const deadline = Date.now() + 60_000
  const { store, childStore, id } = launched(deadline)
  try {
    const notReady = { ready: false, exited: true }
    expect(await awaitResult(store, notReady, id, parent, ["claude-work"], deadline)).toBe(notReady)
    const sent = await childStore.send(child, parent, "done", id, async () => "handed")
    expect(sent.delivery).toBe("handed")
  } finally {
    store.close()
    childStore.close()
  }
})

test("a database error after launch preserves the readiness result", async () => {
  const deadline = Date.now() + 5_000
  const { store, childStore, id } = launched(deadline)
  store.close()
  childStore.close()
  const pending = { ready: false, to: child }
  expect(await awaitResult(store, pending, id, parent, ["claude-work"], deadline)).toBe(pending)
  expect(await awaitResult(store, ready, id, parent, ["claude-work"], deadline)).toEqual({
    ...ready,
    timed_out: true,
  })
})
