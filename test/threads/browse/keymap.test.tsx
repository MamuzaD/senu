import { Database } from "bun:sqlite"
import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createTestRenderer } from "@opentui/core/testing"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { KeymapProvider } from "@opentui/keymap/react"
import { createRoot } from "@opentui/react"
import { act } from "react"

import { Browser } from "~/threads/browse/browser.tsx"
import { agentEntry, type Entry, type Scope } from "~/threads/entries.ts"
import * as pins from "~/threads/pins.ts"
import { listThreads } from "~/threads/thread.ts"
import type { Thread } from "~/threads/thread.ts"

test("older pins take priority over newer threads within the limit", async () => {
  const readPins = spyOn(pins, "readPins").mockReturnValue(["claude:old", "claude:older"])
  try {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const t = await createTestRenderer({ width: 100, height: 22 })
    destroy = () => act(() => t.renderer.destroy())
    const initial: Entry[] = ["new", "old", "older"].map((sessionId, i) => ({
      thread: { sessionId, profile: "claude" } as Thread,
      agent: "claude",
      title: `${sessionId} conversation`,
      cwd: "/p",
      updatedMs: Date.now() - i * RECENT_MS,
      live: null,
    }))
    const keymap = createDefaultOpenTuiKeymap(t.renderer)
    act(() =>
      createRoot(t.renderer).render(
        <KeymapProvider keymap={keymap}>
          <Browser
            initial={initial}
            load={async () => initial}
            watch={async () => ({ merge: (es) => es, scouting: false })}
            live={false}
            preview={false}
            recentMs={RECENT_MS}
            limit={1}
            jump={async () => {}}
            onOpen={() => {}}
          />
        </KeymapProvider>,
      ),
    )
    await act(() => t.renderOnce())
    const frame = t.captureCharFrame()
    expect(frame).toContain("old conversation")
    expect(frame).not.toContain("new conversation")
    expect(frame).not.toContain("older conversation")
  } finally {
    readPins.mockRestore()
  }
})

test("OpenCode previews stay isolated and refresh streamed parts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "senu-preview-cache-"))
  const path = join(dir, "opencode.db")
  const db = new Database(path)
  db.run("PRAGMA journal_mode=WAL")
  db.run(`CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT,
    title TEXT, time_updated INTEGER, time_archived INTEGER, revert TEXT)`)
  db.run(
    "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)",
  )
  db.run(
    "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
  )
  const updatedMs = Date.now()
  for (const name of ["alpha", "beta"]) {
    db.run("INSERT INTO session VALUES (?, NULL, ?, ?, ?, NULL, NULL)", [
      name,
      dir,
      `${name} title`,
      updatedMs,
    ])
    db.run("INSERT INTO message VALUES (?, ?, 1, ?)", [
      name,
      name,
      JSON.stringify({ role: "user" }),
    ])
    db.run("INSERT INTO part VALUES (?, ?, ?, 1, 1, ?)", [
      name,
      name,
      name,
      JSON.stringify({ type: "text", text: `${name} unique message` }),
    ])
  }
  const load = (): Entry[] =>
    listThreads([{ kind: "opencode", name: "default", home: dir }]).threads.map((thread) => ({
      thread,
      agent: thread.agent,
      title: thread.title,
      cwd: dir,
      updatedMs: thread.updatedMs,
      live: null,
    }))
  const initial = load()
  try {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const t = await createTestRenderer({ width: 140, height: 26 })
    destroy = () => act(() => t.renderer.destroy())
    const keymap = createDefaultOpenTuiKeymap(t.renderer)
    act(() =>
      createRoot(t.renderer).render(
        <KeymapProvider keymap={keymap}>
          <Browser
            initial={initial}
            load={async () => load()}
            watch={async () => ({ merge: (es) => es, scouting: false })}
            live={false}
            preview
            recentMs={RECENT_MS}
            jump={async () => {}}
            onOpen={() => {}}
          />
        </KeymapProvider>,
      ),
    )
    await act(() => t.renderOnce())
    expect(t.captureCharFrame()).toContain("alpha unique message")
    db.run("UPDATE part SET data = ?, time_updated = ? WHERE id = 'alpha'", [
      JSON.stringify({ type: "text", text: "new alpha response" }),
      updatedMs + 1,
    ])
    expect(load()[0]?.updatedMs).toBe(updatedMs + 1)
    await act(async () => {
      t.mockInput.pressKey("r")
      await Bun.sleep(20)
    })
    await act(() => t.renderOnce())
    expect(t.captureCharFrame()).toContain("new alpha response")
    expect(t.captureCharFrame()).not.toContain("alpha unique message")
    act(() => t.mockInput.pressKey("j"))
    await act(() => t.renderOnce())
    expect(t.captureCharFrame()).toContain("beta unique message")
    expect(t.captureCharFrame()).not.toContain("alpha unique message")
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

const RECENT_MS = 3 * 24 * 60 * 60 * 1000

let destroy: (() => void) | null = null
afterEach(() => {
  destroy?.()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false })
})

test("live mode moves, waits for kill confirmation, flips with tab, and jumps", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 100, height: 22 })
  destroy = () => act(() => t.renderer.destroy())
  const agents = ["one", "two"].map((label, i) =>
    agentEntry(
      {
        windowId: `@${i}`,
        session: "test",
        windowIndex: i,
        windowName: label,
        paneId: `%${i}`,
        agent: "codex",
        state: "idle",
        activity: 2 - i,
        label,
        source: "live",
      },
      "/p",
    ),
  )
  const saved: Entry = { ...agents[0]!, title: "saved", live: null, updatedMs: Date.now() }
  const initial = [...agents, saved]
  const jumped: Entry[] = []
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={initial}
          load={async () => initial}
          watch={async () => ({ merge: (es) => es, scouting: false })}
          live
          preview={false}
          recentMs={RECENT_MS}
          jump={async (e) => void jumped.push(e)}
          onOpen={() => {}}
        />
      </KeymapProvider>,
    ),
  )
  const press = async (key: string, shift = false) => {
    act(() => t.mockInput.pressKey(key, { shift }))
    await act(() => t.renderOnce())
  }
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("agents")
  expect(t.captureCharFrame()).toContain("test:1")
  expect(t.captureCharFrame()).not.toContain("saved")
  expect(t.captureCharFrame()).not.toContain("no saved thread yet")
  await press("p")
  expect(t.captureCharFrame()).toContain("no saved thread yet")
  await press("p")
  expect(t.captureCharFrame()).not.toContain("no saved thread yet")

  await press("j")
  expect(t.captureCharFrame()).toMatch(/▌.*two/)
  await press("g")
  expect(t.captureCharFrame()).toMatch(/▌.*one/)
  await press("G", true)
  expect(t.captureCharFrame()).toMatch(/▌.*two/)

  await press("x")
  expect(t.captureCharFrame()).toContain("kill this codex")
  await press("a")
  expect(t.captureCharFrame()).not.toContain("kill this codex")

  act(() => t.mockInput.pressTab())
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("saved")
  act(() => t.mockInput.pressTab())
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).not.toContain("saved")

  act(() => t.mockInput.pressEnter())
  await act(() => t.renderOnce())
  expect(jumped.map((e) => e.title)).toEqual(["two"])
})

test("live limits apply after filtering and still hold after a watch update", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 100, height: 22 })
  destroy = () => act(() => t.renderer.destroy())
  const row = (title: string, paneId: string, updatedMs: number, live = true): Entry => ({
    thread: null,
    agent: "codex",
    title,
    cwd: "/p",
    updatedMs,
    live: live
      ? { state: "idle", paneId, windowId: `@${paneId}`, windowIndex: 1, session: "s" }
      : null,
  })
  const initial = [
    row("newer saved", "", 30, false),
    row("first agent", "%1", 20),
    row("second agent", "%2", 10),
  ]
  const fresh = row("fresh agent", "%3", 40)
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={initial}
          load={async () => initial}
          watch={async () => {
            await Bun.sleep(1)
            return { merge: (es) => [fresh, ...es], scouting: false }
          }}
          live
          preview={false}
          recentMs={RECENT_MS}
          limit={1}
          jump={async () => {}}
          onOpen={() => {}}
        />
      </KeymapProvider>,
    ),
  )
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("first agent")
  expect(t.captureCharFrame()).not.toContain("second agent")

  act(() => t.mockInput.pressTab())
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("newer saved")
  expect(t.captureCharFrame()).not.toContain("first agent")
  act(() => t.mockInput.pressTab())
  await act(() => t.renderOnce())

  await act(async () => {
    t.mockInput.pressKey("r")
    await Bun.sleep(10)
  })
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("fresh agent")
  expect(t.captureCharFrame()).toContain("refreshed")
  expect(t.captureCharFrame()).not.toContain("first agent")
  expect(t.captureCharFrame()).not.toContain("second agent")
})

test("live limits prioritize blocked agents over newer idle agents", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 100, height: 22 })
  destroy = () => act(() => t.renderer.destroy())
  const initial: Entry[] = [
    {
      thread: null,
      agent: "codex",
      title: "new idle",
      cwd: "/p",
      updatedMs: 200,
      live: { state: "idle", paneId: "%1", windowId: "@1", windowIndex: 1, session: "s" },
    },
    {
      thread: null,
      agent: "codex",
      title: "old blocked",
      cwd: "/p",
      updatedMs: 100,
      live: { state: "blocked", paneId: "%2", windowId: "@2", windowIndex: 1, session: "s" },
    },
  ]
  const jumped: Entry[] = []
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={initial}
          load={async () => initial}
          watch={async () => ({ merge: (es) => es, scouting: false })}
          live
          preview={false}
          recentMs={RECENT_MS}
          limit={1}
          jump={async (e) => void jumped.push(e)}
          onOpen={() => {}}
        />
      </KeymapProvider>,
    ),
  )
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("old blocked")
  expect(t.captureCharFrame()).not.toContain("new idle")
  act(() => t.mockInput.pressEnter())
  expect(jumped).toEqual([initial[1]!])
})

test("a partial start loads every thread right away, with the older ones' place held", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 100, height: 22 })
  destroy = () => act(() => t.renderer.destroy())
  const running: Entry = {
    thread: { sessionId: "t", profile: "codex-p" } as Entry["thread"],
    agent: "codex",
    title: "running thread",
    cwd: "/p",
    updatedMs: Date.now(),
    live: { state: "idle", paneId: "%1", windowId: "@1", windowIndex: 1, session: "s" },
  }
  const older: Entry = {
    ...running,
    thread: { sessionId: "old", profile: "codex-p" } as Entry["thread"],
    title: "older thread",
    updatedMs: Date.now() - 10 * RECENT_MS,
    live: null,
  }
  const scopes: Scope[] = []
  const loaded = Promise.withResolvers<Entry[]>()
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={[running]}
          load={(scope) => {
            scopes.push(scope)
            return loaded.promise
          }}
          watch={async () => ({ merge: (es) => es, scouting: false })}
          live={false}
          preview={true}
          recentMs={RECENT_MS}
          partial
          jump={async () => {}}
          onOpen={() => {}}
        />
      </KeymapProvider>,
    ),
  )
  await act(() => t.renderOnce())
  expect(scopes).toEqual(["all"])
  expect(t.captureCharFrame()).toContain("running thread")
  expect(t.captureCharFrame()).toContain("older …")
  expect(t.captureCharFrame()).toContain("threads  1")
  await act(async () => loaded.resolve([running, older]))
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("running thread")
  expect(t.captureCharFrame()).toContain("older 1")
  expect(t.captureCharFrame()).toContain("threads  2")
})

test("the same session in two profiles is two rows the cursor can reach", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 100, height: 22 })
  destroy = () => act(() => t.renderer.destroy())
  const copy = (profile: string, updatedMs: number): Entry => ({
    thread: { sessionId: "same", profile } as Entry["thread"],
    agent: "claude",
    title: profile,
    cwd: "/",
    updatedMs,
    live: null,
  })
  const opened: Entry[] = []
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={[copy("claude-work", Date.now()), copy("claude-personal", Date.now() - 1000)]}
          load={async () => []}
          watch={async () => ({ merge: (es) => es, scouting: false })}
          live={false}
          preview={false}
          recentMs={RECENT_MS}
          jump={async () => {}}
          onOpen={(e) => opened.push(e)}
        />
      </KeymapProvider>,
    ),
  )
  await act(() => t.renderOnce())
  act(() => t.mockInput.pressKey("j"))
  act(() => t.mockInput.pressEnter())
  expect(opened.map((e) => e.title)).toEqual(["claude-personal"])
})

test("Esc clears a filter before it quits, and a gone folder is said instead of opened", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 100, height: 22 })
  destroy = () => act(() => t.renderer.destroy())
  const entry = (title: string, cwd: string): Entry => ({
    thread: { sessionId: title, profile: "claude-p" } as Entry["thread"],
    agent: "claude",
    title,
    cwd,
    updatedMs: Date.now(),
    live: null,
  })
  const opened: Entry[] = []
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={[entry("kept", "/"), entry("moved", "/gone/away")]}
          load={async () => []}
          watch={async () => ({ merge: (es) => es, scouting: false })}
          live={false}
          preview={false}
          recentMs={RECENT_MS}
          jump={async () => {}}
          onOpen={(e) => opened.push(e)}
        />
      </KeymapProvider>,
    ),
  )
  const destroyed = spyOn(t.renderer, "destroy")
  await act(() => t.renderOnce())
  for (const key of ["/", "m", "o", "v", "e", "d"]) act(() => t.mockInput.pressKey(key))
  act(() => t.mockInput.pressEnter())
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).not.toContain("kept")

  act(() => t.mockInput.pressEnter())
  await act(() => t.renderOnce())
  expect(opened).toEqual([])
  expect(t.captureCharFrame()).toContain("/gone/away no longer exists")

  const escape = () =>
    act(async () => {
      t.mockInput.pressEscape()
      await Bun.sleep(50)
    })
  await escape()
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("kept")
  expect(destroyed).not.toHaveBeenCalled()
  // Esc after a count only drops the count
  act(() => t.mockInput.pressKey("5"))
  await escape()
  expect(destroyed).not.toHaveBeenCalled()
  await escape()
  expect(destroyed).toHaveBeenCalled()
  destroyed.mockRestore()
})

test("Antigravity threads with an empty or gone cwd still open", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 100, height: 22 })
  destroy = () => act(() => t.renderer.destroy())
  const opened: Entry[] = []
  const agyEntry: Entry = {
    thread: { sessionId: "agy-1", profile: "antigravity-personal" } as Entry["thread"],
    agent: "antigravity",
    title: "Search chats",
    cwd: "",
    updatedMs: Date.now(),
    live: null,
  }
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={[agyEntry]}
          load={async () => []}
          watch={async () => ({ merge: (es) => es, scouting: false })}
          live={false}
          preview={false}
          recentMs={RECENT_MS}
          jump={async () => {}}
          onOpen={(e) => opened.push(e)}
        />
      </KeymapProvider>,
    ),
  )
  await act(() => t.renderOnce())
  act(() => t.mockInput.pressEnter())
  await act(() => t.renderOnce())
  expect(opened.map((e) => e.title)).toEqual(["Search chats"])
  expect(t.captureCharFrame()).not.toContain("no longer exists")
})

test("a click or h/l picks the pane j/k move in, Esc goes back, and K/J move the other", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 100, height: 22 })
  destroy = () => act(() => t.renderer.destroy())
  const entry = (title: string, updatedMs: number): Entry => ({
    thread: { sessionId: title, profile: "claude-p", transcript: "/missing" } as Entry["thread"],
    agent: "claude",
    title,
    cwd: "/",
    updatedMs,
    live: null,
  })
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={[entry("first", Date.now()), entry("second", Date.now() - 1000)]}
          load={async () => []}
          watch={async () => ({ merge: (es) => es, scouting: false })}
          live={false}
          preview={true}
          recentMs={RECENT_MS}
          jump={async () => {}}
          onOpen={() => {}}
        />
      </KeymapProvider>,
    ),
  )
  const press = async (key: string, shift = false) => {
    act(() => t.mockInput.pressKey(key, { shift }))
    await act(() => t.renderOnce())
  }
  const click = async (x: number) => {
    await act(() => t.mockMouse.click(x, 10))
    await act(() => t.renderOnce())
  }
  await act(() => t.renderOnce())

  await click(70)
  await press("j")
  expect(t.captureCharFrame()).toMatch(/▌.*first/)
  await act(async () => {
    t.mockInput.pressEscape()
    await Bun.sleep(50)
  })
  await press("j")
  expect(t.captureCharFrame()).toMatch(/▌.*second/)

  await click(70)
  await press("k")
  expect(t.captureCharFrame()).toMatch(/▌.*second/)
  await click(10)
  await press("k")
  expect(t.captureCharFrame()).toMatch(/▌.*first/)

  // l and h do the same from the keyboard, and K/J move the other pane
  await press("l")
  await press("j")
  expect(t.captureCharFrame()).toMatch(/▌.*first/)
  await press("j", true)
  expect(t.captureCharFrame()).toMatch(/▌.*second/)
  await press("h")
  await press("k", true)
  expect(t.captureCharFrame()).toMatch(/▌.*second/)
  await press("k")
  expect(t.captureCharFrame()).toMatch(/▌.*first/)
})

test("the list's scrollbar scrolls by its thumb, and the selection stays on screen", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 100, height: 22 })
  destroy = () => act(() => t.renderer.destroy())
  const entry = (i: number): Entry => ({
    thread: { sessionId: `t${i}`, profile: "claude-p", transcript: "/missing" } as Entry["thread"],
    agent: "claude",
    title: `thread ${i}`,
    cwd: "/",
    updatedMs: Date.now() - i * 1000,
    live: null,
  })
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={Array.from({ length: 12 }, (_, i) => entry(i))}
          load={async () => []}
          watch={async () => ({ merge: (es) => es, scouting: false })}
          live={false}
          preview={true}
          recentMs={RECENT_MS}
          jump={async () => {}}
          onOpen={() => {}}
        />
      </KeymapProvider>,
    ),
  )
  await act(() => t.renderOnce())
  // The list's scrollbar shares the divider's column, where the preview starts
  const bar = t.captureCharFrame().split("\n")[1]!.indexOf("│")
  const click = async (y: number) => {
    await act(() => t.mockMouse.click(bar, y))
    await act(() => t.renderOnce())
  }
  // A click on the track brings the thumb there: the bottom shows the last threads
  await click(20)
  expect(t.captureCharFrame()).toContain("thread 11")
  expect(t.captureCharFrame()).not.toContain("thread 0 ")
  expect(t.captureCharFrame()).toMatch(/▌.*thread \d+/)
  await click(4)
  expect(t.captureCharFrame()).toContain("thread 0")
  const atTop = t.captureCharFrame()

  // Pressing the thumb holds it where it is; dragging scrolls the list by as much
  await act(() => t.mockMouse.pressDown(bar, 5))
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toBe(atTop)
  await act(() => t.mockMouse.moveTo(bar, 20))
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("thread 11")
  await act(() => t.mockMouse.release(bar, 20))
})

test("scrolling the preview to the top reads further back, to the start of the thread", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 100, height: 22 })
  destroy = () => act(() => t.renderer.destroy())
  const transcript = join(mkdtempSync(join(tmpdir(), "senu-preview-")), "long.jsonl")
  const turn = (i: number) =>
    JSON.stringify({ type: "user", cwd: "/", message: { role: "user", content: `turn ${i}` } })
  writeFileSync(transcript, Array.from({ length: 100 }, (_, i) => turn(i) + "\n").join(""))
  const thread = {
    sessionId: "long",
    agent: "claude",
    profile: "claude-p",
    home: "/h",
    title: "long thread",
    cwd: "/",
    updatedMs: Date.now(),
    transcript,
  } as const
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={[
            {
              thread,
              agent: "claude",
              title: thread.title,
              cwd: "/",
              updatedMs: thread.updatedMs,
              live: null,
            },
          ]}
          load={async () => []}
          watch={async () => ({ merge: (es) => es, scouting: false })}
          live={false}
          preview={true}
          recentMs={RECENT_MS}
          jump={async () => {}}
          onOpen={() => {}}
        />
      </KeymapProvider>,
    ),
  )
  const press = async (key: string) => {
    act(() => t.mockInput.pressKey(key))
    await act(() => t.renderOnce())
  }
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("turn 99")
  await press("l")
  for (let i = 0; i < 4 && !t.captureCharFrame().includes("turn 0 "); i++) await press("g")
  expect(t.captureCharFrame()).toMatch(/turn 0\s/)
  expect(t.captureCharFrame()).toContain("start of thread")
})

test("search sorts message-only matches in by recency, previews the citation, and cancels stale queries", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const t = await createTestRenderer({ width: 140, height: 26 })
  destroy = () => act(() => t.renderer.destroy())
  const initial: Entry[] = ["alpha", "beta"].map((sessionId) => ({
    thread: {
      sessionId,
      profile: "claude-work",
      agent: "claude",
      transcript: "/missing-fixture",
      updatedMs: 1,
    } as Thread,
    agent: "claude",
    title: `${sessionId} conversation`,
    cwd: "/p",
    updatedMs: Date.now(),
    live: null,
  }))
  // An old title match, which a recent message-only match should outrank
  initial.push({
    ...initial[0]!,
    thread: { ...initial[0]!.thread!, sessionId: "gamma" },
    title: "old needle notes",
    updatedMs: Date.now() - 2 * RECENT_MS,
  })
  const calls: {
    query: string
    signal: AbortSignal
    result: ReturnType<typeof Promise.withResolvers<Map<string, string>>>
  }[] = []
  const keymap = createDefaultOpenTuiKeymap(t.renderer)
  act(() =>
    createRoot(t.renderer).render(
      <KeymapProvider keymap={keymap}>
        <Browser
          initial={initial}
          load={async () => initial}
          watch={async () => ({ merge: (es) => es, scouting: false })}
          live={false}
          preview
          recentMs={RECENT_MS}
          jump={async () => {}}
          onOpen={() => {}}
          searchMessages={(query, signal) => {
            const result = Promise.withResolvers<Map<string, string>>()
            calls.push({ query, signal, result })
            return result.promise
          }}
        />
      </KeymapProvider>,
    ),
  )
  await act(() => t.renderOnce())
  act(() => t.mockInput.pressKey("/"))
  for (const key of "ne") act(() => t.mockInput.pressKey(key))
  await act(async () => {
    await Bun.sleep(350)
  })
  expect(calls).toHaveLength(0)
  for (const key of "edle") act(() => t.mockInput.pressKey(key))
  await act(async () => {
    await Bun.sleep(350)
  })
  expect(calls[0]?.query).toBe("needle")
  await act(async () => {
    calls[0]!.result.resolve(new Map([["claude-work:beta", "/fixture.jsonl:7\nneedle evidence"]]))
  })
  await act(() => t.renderOnce())
  const frame = t.captureCharFrame()
  expect(frame).toContain("\u{EA6B}")
  expect(frame.indexOf("beta conversation")).toBeLessThan(frame.indexOf("old needle notes"))
  expect(t.captureCharFrame()).not.toContain("alpha conversation")
  expect(t.captureCharFrame()).toContain("/fixture.jsonl:7")
  expect(t.captureCharFrame()).toContain("needle evidence")
  act(() => t.mockInput.pressKey("x"))
  expect(calls[0]!.signal.aborted).toBe(true)
  await act(async () => {
    t.mockInput.pressEscape()
    await Bun.sleep(50)
  })
  await act(() => t.renderOnce())
  expect(t.captureCharFrame()).toContain("alpha conversation")
  expect(t.captureCharFrame()).toContain("beta conversation")
  // A repeated query reuses its hits instead of scanning again
  act(() => t.mockInput.pressKey("/"))
  for (const key of "needle") act(() => t.mockInput.pressKey(key))
  await act(async () => {
    await Bun.sleep(350)
  })
  await act(() => t.renderOnce())
  expect(calls).toHaveLength(1)
  expect(t.captureCharFrame()).toContain("needle evidence")
})
