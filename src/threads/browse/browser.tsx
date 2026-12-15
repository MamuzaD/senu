import { existsSync } from "node:fs"
import { basename } from "node:path"

import { TextAttributes, type MouseEvent, type RGBA } from "@opentui/core"
import { useBindings } from "@opentui/keymap/react"
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react"
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react"

import { byAttention as rankRows, type Attention } from "~/threads/live/collect.ts"
import { mux } from "~/threads/live/mux.ts"
import { inRex, rexJumpClient } from "~/threads/live/rex.ts"
import { runApp } from "~/ui/app.tsx"
import { Canvas, CanvasView } from "~/ui/canvas.tsx"
import { DIVE_MS, paintSenu, rowGlow, type DivePlan } from "~/ui/dive.ts"
import { useFlash, usePoll, useSelectionDone } from "~/ui/hooks.ts"
import { fitHints, useHints, type Hint, type HintBinding } from "~/ui/keys.ts"
import { FPS, now, reducedMotion, useTicker } from "~/ui/motion.ts"
import { brand, colors, hex, icons, mix, noColor, states } from "~/ui/theme.ts"
import { formatDuration } from "~/usage/format.ts"

import { copy } from "../clipboard.ts"
import { mergeLoaded, type Entry, type Scope } from "../entries.ts"
import { readPins, togglePin, writePins } from "../pins.ts"
import { resumeCwd } from "../resume.ts"
import { previewAt, threadKey, type Thread, type ToolKind, type Turn } from "../thread.ts"

const REFRESH_MS = 5000
const WATCH_MS = 1000
const PER_ROW = 3
const RULE_ROW = 3
const HEAD_ROWS = RULE_ROW + 1
const PREVIEW_MIN_WIDTH = 90
const LIST_MIN_WIDTH = 36
const MESSAGE_LINES = 6
const WHEEL_LINES = 3

const keysFor = (live: boolean, panes: boolean): HintBinding[] => [
  { key: "j", cmd: "move-down", desc: "j/k move" },
  { key: "k", cmd: "move-up" },
  { key: "down", cmd: "move-down" },
  { key: "up", cmd: "move-up" },
  { key: "ctrl+d", cmd: "half-down", desc: "^d/^u page" },
  { key: "ctrl+u", cmd: "half-up" },
  { key: "ctrl+f", cmd: "page-down" },
  { key: "ctrl+b", cmd: "page-up" },
  { key: "shift+h", cmd: "screen-top" },
  { key: "shift+m", cmd: "screen-middle" },
  { key: "shift+l", cmd: "screen-bottom" },
  { key: "g", cmd: "first" },
  { key: "shift+g", cmd: "last" },
  { key: "return", cmd: "open", desc: live ? "⏎ jump" : "⏎ open" },
  { key: "/", cmd: "search", desc: "/ search" },
  { key: "p", cmd: "preview", desc: "p preview" },
  { key: "l", cmd: "focus-preview", ...(panes && { desc: "h/l pane" }) },
  { key: "right", cmd: "focus-preview" },
  { key: "h", cmd: "focus-list" },
  { key: "left", cmd: "focus-list" },
  // The other pane's j/k
  { key: "shift+k", cmd: "other-up", ...(panes && { desc: "K/J other" }) },
  { key: "shift+j", cmd: "other-down" },
  { key: "ctrl+y", cmd: "preview-older" },
  { key: "ctrl+e", cmd: "preview-newer" },
  { key: "y", cmd: "copy-id", desc: "y copy" },
  { key: "shift+y", cmd: "copy-path" },
  { key: "m", cmd: "pin", desc: "m pin" },
  { key: "x", cmd: "kill", desc: "x kill" },
  { key: "r", cmd: "refresh", desc: "r refresh" },
  { key: "tab", cmd: "live", desc: live ? "tab all" : "tab live" },
  { key: "q", cmd: "quit", desc: "q quit" },
  { key: "escape", cmd: "back" },
  ...Array.from({ length: 10 }, (_, d) => ({ key: String(d), cmd: `count-${d}` })),
]

const BOLD = TextAttributes.BOLD
const faint = hex("#3b3d57")

const STARS: [number, number, string][] = [
  [0.14, 0, "·"],
  [0.31, 1, "·"],
  [0.47, 0, "✦"],
  [0.6, 1, "·"],
  [0.72, 0, "·"],
  [0.83, 1, "⋆"],
]

const keyOf = (e: Entry | undefined) =>
  e?.thread ? threadKey(e.thread.profile, e.thread.sessionId) : (e?.live?.paneId ?? "")
const project = (e: Entry) => (e.cwd ? basename(e.cwd) : "")
const profileName = (e: Entry) => {
  const name = e.thread?.profile.slice(e.agent.length + 1)
  return name === "default" ? "" : name
}

function age(ms: number) {
  const s = (Date.now() - ms) / 1000
  return s < 60 ? "now" : formatDuration(s)
}

export function matches(e: Entry, query: string): boolean {
  const hay = [
    e.title,
    project(e),
    e.thread?.profile ?? "",
    e.thread?.sessionId ?? "",
    e.live?.session ?? "",
    e.agent,
  ]
    .join(" ")
    .toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((token) => hay.includes(token))
}

/** Where `query` shows in `text`: the whole phrase wherever it appears, else each of its words */
export function highlights(text: string, query: string): [number, number][] {
  const needle = query.trim().toLowerCase().replace(/\s+/g, " ")
  if (!needle) return []
  const lower = text.toLowerCase()
  const whole: [number, number][] = []
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length))
    whole.push([at, at + needle.length])
  if (whole.length) return whole
  // Search matches each word only at the start of one, so `is` skips `this`
  return needle.split(" ").flatMap((word) => {
    const start = /^[a-z0-9]/.test(word) ? "(?<![a-z0-9])" : ""
    const pattern = new RegExp(start + word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"), "g")
    return [...lower.matchAll(pattern)].map((m): [number, number] => [
      m.index,
      m.index + word.length,
    ])
  })
}

// NO_COLOR drops the background, and the selected row's title is bold already
const MARK = noColor ? BOLD | TextAttributes.UNDERLINE : BOLD

function paintMarked(
  c: Canvas,
  x: number,
  y: number,
  text: string,
  fg: RGBA,
  query: string,
  opts: { attrs?: number; max?: number } = {},
): number {
  const end = c.text(x, y, text, fg, opts)
  for (const [from, to] of highlights(text, query))
    c.text(x + Bun.stringWidth(text.slice(0, from)), y, text.slice(from, to), brand.papyrus, {
      ...opts,
      bg: brand.shadow,
      attrs: MARK,
    })
  return end
}

const ranked = (e: Entry) => ({
  state: e.live?.state ?? "idle",
  activity: e.updatedMs,
  host: e.live?.host,
  session: e.live?.session ?? "",
  windowIndex: e.live?.windowIndex ?? 0,
})
const byAttention = (a: Entry, b: Entry) => rankRows(ranked(a), ranked(b))

/** What to search saved messages for: a shorter query would match nearly every transcript */
const messageQuery = (query: string) => (query.trim().length >= 3 ? query.trim() : "")

/** Pinned threads come first, in pin order, and stay there whether or not they're running. */
export function sections(
  entries: Entry[],
  recentMs: number,
  pins: string[] = [],
  at = Date.now(),
): { label: string; entries: Entry[] }[] {
  const old = (e: Entry) => at - e.updatedMs > recentMs
  const rank = new Map(pins.map((key, i) => [key, i]))
  const pinned = (e: Entry) => !!e.thread && rank.has(keyOf(e))
  const rest = entries.filter((e) => !pinned(e))
  return [
    {
      label: "pinned",
      entries: entries.filter(pinned).toSorted((a, b) => rank.get(keyOf(a))! - rank.get(keyOf(b))!),
    },
    { label: "running", entries: rest.filter((e) => e.live).toSorted(byAttention) },
    { label: "recent", entries: rest.filter((e) => !e.live && !old(e)) },
    { label: "older", entries: rest.filter((e) => !e.live && old(e)) },
  ].filter((s) => s.entries.length)
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
const TOOL_WORDS: [ToolKind, (n: number) => string][] = [
  ["read", (n) => `read ${plural(n, "file")}`],
  ["edit", (n) => `changed ${plural(n, "file")}`],
  ["run", (n) => `ran ${plural(n, "command")}`],
  ["search", (n) => `searched ${plural(n, "time")}`],
  ["web", (n) => `fetched ${plural(n, "page")}`],
  ["agent", (n) => plural(n, "agent call")],
  ["other", (n) => plural(n, "other tool")],
]

export function toolSummary(tools: Partial<Record<ToolKind, number>>): string {
  return TOOL_WORDS.flatMap(([kind, say]) => (tools[kind] ? [say(tools[kind])] : [])).join(" · ")
}

export function wrap(text: string, width: number, maxLines: number): string[] {
  const lines: string[] = []
  for (const para of text.split("\n")) {
    let line = ""
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word
      if (Bun.stringWidth(next) <= width) line = next
      else {
        if (line) lines.push(line)
        line = Bun.stringWidth(word) > width ? `${word.slice(0, width - 1)}…` : word
      }
      if (lines.length >= maxLines) break
    }
    if (line && lines.length < maxLines) lines.push(line)
    if (lines.length >= maxLines) break
  }
  const more = lines.length >= maxLines && text.length > lines.join(" ").length
  if (more && lines.length) lines[lines.length - 1] = `${lines.at(-1)!.slice(0, width - 1)}…`
  return lines
}

export interface Line {
  text: string
  fg: RGBA
  mark: string
}

/** `whole` marks a fully read thread, which gets a start line once it outgrows `rows` */
export function previewLines(turns: Turn[], width: number, whole = false, rows = Infinity): Line[] {
  const lines: Line[] = []
  for (const t of turns) {
    if (lines.length) lines.push({ text: "", fg: colors.dim, mark: "" })
    if ("tools" in t)
      for (const text of wrap(`⚙ ${toolSummary(t.tools)}`, width, 2))
        lines.push({ text, fg: colors.dim, mark: "" })
    else
      wrap(t.text.replaceAll("**", ""), width, MESSAGE_LINES).forEach((text, i) =>
        lines.push({
          text,
          fg: t.fromUser ? brand.papyrus : colors.fg,
          mark: t.fromUser && i === 0 ? ">" : "",
        }),
      )
  }
  if (whole && lines.length > rows)
    lines.unshift(
      { text: "start of thread", fg: colors.dim, mark: "" },
      { text: "", fg: colors.dim, mark: "" },
    )
  return lines
}

export function layout(width: number, showPreview: boolean) {
  const split = showPreview && width >= PREVIEW_MIN_WIDTH
  const listW = split ? Math.max(LIST_MIN_WIDTH, Math.floor(width * 0.35)) : width
  const previewX = split ? listW : -2
  return { split, listW, previewX, previewTextW: width - previewX - 6 }
}

type Row =
  /** `folded` is set only on a section that folds: true while its threads are hidden */
  | { kind: "header"; label: string; count: number | null; folded?: boolean }
  | { kind: "entry"; entry: Entry }

/** The pane j/k and friends move in; a click picks it */
type Focus = "list" | "preview"

interface View {
  rows: Row[]
  sel: Entry | null
  top: number
  width: number
  height: number
  query: string
  searching: boolean
  total: number
  showPreview: boolean
  focus: Focus
  turns: Turn[] | null
  /** Threads listed for a match in their messages, not their titles */
  inMessages: Set<Entry>
  /** What to highlight in the preview: the query, when it previews a message hit */
  mark: string
  /** The preview holds the selected thread from its first turn */
  whole: boolean
  hiddenBelow: number
  /** The scrollbar the mouse is holding, if any */
  dragging: Focus | null
  note: string
  count: string
  confirming: Entry | null
  jumpPrompt: string
  hints: Hint[]
  live: boolean
  scouting: boolean
  senu: DivePlan | null
}

const rowHeight = (r: Row) => (r.kind === "header" ? 2 : PER_ROW)

function paintList(c: Canvas, v: View, x0: number, w: number) {
  const right = x0 + w - 2
  let y = 1
  if (v.live) {
    let x = c.text(x0 + 1, y, "agents", brand.sand, { attrs: BOLD }) + 1
    for (const s of [
      "blocked",
      "error",
      "done",
      "working",
      "idle",
    ] as const satisfies Attention[]) {
      const n = v.rows.filter((r) => r.kind === "entry" && r.entry.live?.state === s).length
      if (!n) continue
      x =
        c.text(x + 1, y, states[s].glyph, states[s].fg, { attrs: states[s].bold ? BOLD : 0 }) +
        (s === "idle" ? 1 : 0)
      x = c.text(x + 1, y, String(n), colors.muted)
    }
    if (!noColor)
      for (const [fx, sy, ch] of STARS) {
        const sx = x0 + Math.round(fx * (w - 10))
        if (sy !== y || sx > x + 1)
          c.put(sx, sy, ch, mix(faint, brand.papyrus, ch === "·" ? 0.25 : 0.45))
      }
  } else {
    let x = c.text(x0 + 1, y, "threads", brand.sand, { attrs: BOLD })
    x = c.text(x + 2, y, String(v.total), colors.muted)
    const running = v.rows.filter((r) => r.kind === "entry" && r.entry.live).length
    if (running) c.text(x + 2, y, `${states.working.glyph} ${running}`, states.working.fg)
  }

  y = 2
  if (v.searching || v.query) {
    let sx = c.text(x0 + 1, y, "/ ", brand.gold, { attrs: BOLD })
    sx = c.text(sx, y, v.query, brand.papyrus, { max: right })
    if (v.searching) c.put(sx, y, "▏", brand.gold)
  }
  paintRule(c, x0 + 1, right + 1, v.showPreview && v.focus === "list")

  y = HEAD_ROWS
  const bottom = v.height - 1
  const glow = v.senu ? rowGlow(v.senu) : { from: Infinity, k: 0 }
  for (let i = v.top; i < v.rows.length && y < bottom; i++) {
    const r = v.rows[i]!
    if (y + rowHeight(r) - 1 > bottom) break
    if (r.kind === "header") {
      const hx = c.text(x0 + 1, y, r.label, colors.muted, { attrs: BOLD })
      const cx = c.text(hx + 1, y, r.count === null ? "…" : String(r.count), colors.dim)
      if (r.folded !== undefined) c.text(cx + 1, y, r.folded ? "▸" : "▾", colors.dim)
      y += rowHeight(r)
      continue
    }
    const e = r.entry
    const selected = v.sel === e
    const lit = (fg: RGBA, col: number) =>
      selected && col >= glow.from ? mix(fg, brand.gold, glow.k) : fg
    if (selected) for (const dy of [0, 1]) c.put(x0 + 1, y + dy, "▌", brand.gold)
    if (e.live) {
      const st = states[e.live.state]
      c.put(x0 + 3, y, st.glyph, lit(st.fg, x0 + 3), { attrs: st.bold ? BOLD : 0 })
    }
    const when = age(e.updatedMs)
    const whenX = right - when.length + 1
    const titleFg = lit(selected ? brand.papyrus : e.live ? colors.fg : colors.muted, x0 + 5)
    const end = paintMarked(c, x0 + 5, y, e.title, titleFg, v.query, {
      attrs: selected ? BOLD : 0,
      max: whenX - 1,
    })
    if (end >= whenX - 1 && Bun.stringWidth(e.title) > whenX - 1 - (x0 + 5))
      c.put(whenX - 2, y, "…", titleFg)
    c.text(whenX, y, when, lit(colors.dim, whenX))

    const agentFg = noColor ? colors.fg : colors[e.agent]
    let mx = c.text(x0 + 5, y + 1, icons[e.agent], agentFg)
    const host = e.live?.host
    if (host) mx = c.text(mx + 2, y + 1, `${icons.host} ${host}`, colors.dim, { max: right })
    const profile = profileName(e)
    if (profile) mx = c.text(mx + 1, y + 1, profile, colors.dim, { max: right })
    const proj = project(e)
    if (proj) mx = c.text(mx + 2, y + 1, proj, selected ? brand.sand : colors.muted, { max: right })
    if (e.live) {
      mx = c.text(mx + 2, y + 1, e.live.session, colors.muted, { max: right })
      c.text(mx, y + 1, `:${e.live.windowIndex}`, colors.dim, { max: right })
    }
    if (v.inMessages.has(e)) c.text(right, y + 1, icons.message, lit(brand.gold, right))
    y += rowHeight(r)
  }
  if (!v.rows.length) {
    const empty = v.query ? "no threads match" : v.live ? "no agents in sight" : "no threads yet"
    c.text(x0 + 5, HEAD_ROWS, empty, colors.dim)
  }
}

/** A pane's header rule, gold on the focused pane */
function paintRule(c: Canvas, from: number, to: number, focused: boolean) {
  for (let i = from; i < to; i++) c.put(i, RULE_ROW, "─", focused ? brand.gold : colors.rule)
}

function paintPreview(c: Canvas, v: View, x0: number, w: number) {
  for (let y = 0; y < v.height - 1; y++) c.put(x0, y, "│", colors.rule)
  const left = x0 + 2
  const width = w - 3
  const e = v.sel
  if (!e) return
  c.text(left, 1, e.title, brand.papyrus, { attrs: BOLD, max: left + width })
  const meta = [e.agent, profileName(e), project(e), e.live?.state, age(e.updatedMs)]
    .filter(Boolean)
    .join(" · ")
  c.text(left, 2, meta, colors.dim, { max: left + width })
  paintRule(c, left, left + width, v.focus === "preview")

  const top = HEAD_ROWS
  const bottom = v.height - 2
  if (!e.thread) {
    c.text(left, top, "no saved thread yet", colors.dim)
    return
  }
  if (!v.turns) {
    c.text(left, top, "reading…", colors.dim)
    return
  }
  const rows = bottom - top + 1
  const lines = previewLines(v.turns, width - 3, v.whole, rows)
  const end = lines.length - v.hiddenBelow
  const start = Math.max(0, end - rows)
  lines.slice(start, end).forEach((line, i) => {
    const y = top + i
    if (line.mark) c.text(left, y, line.mark, brand.gold, { attrs: BOLD })
    paintMarked(c, left + 2, y, line.text, line.fg, v.mark, { max: left + width - 1 })
  })
  if (lines.length > rows) {
    const bar = left + width - 1
    const { size, at } = thumbOf(rows, lines.length, start)
    for (let i = 0; i < rows; i++) {
      const on = i >= at && i < at + size
      const thumbFg = v.dragging === "preview" ? brand.gold : colors.dim
      c.put(bar, top + i, on ? "┃" : "│", on ? thumbFg : colors.rule)
    }
  }
}

/** A scrollbar's thumb on a `track`-row bar, for `total` lines with `above` of them scrolled past */
function thumbOf(track: number, total: number, above: number) {
  const size = Math.max(1, Math.round((track * track) / total))
  const at = Math.round((Math.min(above, total - track) / (total - track)) * (track - size))
  return { size, at }
}

/** The lines scrolled past when the thumb sits at `at`; the inverse of `thumbOf` */
function aboveAt(track: number, total: number, size: number, at: number) {
  const room = track - size
  return room > 0 ? Math.round((Math.max(0, Math.min(at, room)) / room) * (total - track)) : 0
}

function paintListBar(c: Canvas, v: View, x: number) {
  const rows = v.height - HEAD_ROWS - 1
  const heights = v.rows.map(rowHeight)
  const total = heights.reduce((a, b) => a + b, 0)
  if (total <= rows) return
  const above = heights.slice(0, v.top).reduce((a, b) => a + b, 0)
  const { size, at } = thumbOf(rows, total, above)
  for (let i = 0; i < rows; i++) {
    const on = i >= at && i < at + size
    const thumbFg = v.dragging === "list" ? brand.gold : colors.dim
    c.put(x, HEAD_ROWS + i, on ? "┃" : "│", on ? thumbFg : colors.rule)
  }
}

function paint(v: View): Canvas {
  const c = new Canvas(v.width, v.height)
  const { split, listW, previewX } = layout(v.width, v.showPreview)
  if (!v.showPreview || split) paintList(c, v, 0, listW)
  if (v.showPreview) paintPreview(c, v, previewX, v.width - previewX)
  if (!v.showPreview || split) paintListBar(c, v, split ? listW : v.width - 1)

  const fy = v.height - 1
  if (v.confirming) {
    let kx = c.text(1, fy, "kill this ", colors.bad)
    kx = c.text(kx, fy, v.confirming.agent, colors.bad, { attrs: BOLD })
    const host = v.confirming.live?.host
    if (host) kx = c.text(kx, fy, ` on ${host}`, colors.bad, { max: v.width - 9 })
    const title = v.confirming.title
    const room = v.width - kx - 40
    if (room > 8)
      kx = c.text(
        kx,
        fy,
        ` “${Bun.stringWidth(title) > room ? `${title.slice(0, room - 1)}…` : title}”`,
        colors.bad,
      )
    kx = c.text(kx, fy, "?  ", colors.bad)
    kx = c.text(kx, fy, "y", brand.papyrus, { attrs: BOLD })
    c.text(kx, fy, " kill · any other key keeps it", colors.muted)
  } else if (v.jumpPrompt) c.text(1, fy, v.jumpPrompt, brand.gold)
  else if (v.note) c.text(1, fy, v.note, brand.gold)
  else {
    const diving = v.senu?.t != null
    const watch = !v.live
      ? ""
      : diving
        ? "senu dives"
        : v.scouting
          ? "senu scouts live"
          : "senu keeps watch"
    const room = v.width - v.count.length - 4
    const hint = v.searching
      ? "type to filter · ⏎ done · esc clear"
      : fitHints(v.hints, room - watch.length - 2, ["open", "search", "quit"])
    c.text(1, fy, hint, colors.dim)
    if (watch && !v.count && Bun.stringWidth(hint) + watch.length + 2 <= room) {
      const fg = diving ? brand.gold : v.scouting ? brand.dusk : brand.shadow
      c.text(v.width - watch.length - 1, fy, watch, fg)
    }
  }
  if (v.count) c.text(v.width - v.count.length - 2, fy, v.count, brand.gold, { attrs: BOLD })
  if (v.senu && (!v.showPreview || split) && listW >= 30) paintSenu(c, v.senu)
  return c
}

const turnsCache = new Map<string, { turns: Turn[]; more: boolean }>()

function turnsOf(t: Thread, depth: number): { turns: Turn[]; more: boolean } {
  // OpenCode's sessions share one database, so the transcript alone doesn't name a thread
  const key = `${t.transcript}:${t.sessionId}:${t.updatedMs}:${depth}`
  let read = turnsCache.get(key)
  if (!read) {
    try {
      read = previewAt(t, depth)
    } catch {
      read = { turns: [], more: false }
    }
    turnsCache.set(key, read)
  }
  return read
}

export type SearchMessages = (query: string, signal: AbortSignal) => Promise<Map<string, string>>

export type Load = (scope: Scope) => Promise<Entry[]>
export type Watch = () => Promise<{ merge: (entries: Entry[]) => Entry[]; scouting: boolean }>

export function Browser({
  initial,
  load,
  watch,
  live: startLive,
  limit = Infinity,
  preview: startPreview,
  recentMs,
  partial = false,
  jump,
  searchMessages,
  onOpen,
}: {
  initial: Entry[]
  load: Load
  watch: Watch
  live: boolean
  limit?: number
  /** Whether the preview starts open, when the terminal is wide enough */
  preview: boolean
  /** Threads untouched longer than this fold into "older" */
  recentMs: number
  /** `initial` holds only some saved threads, so the rest load right away. */
  partial?: boolean
  jump: (e: Entry, rexClientId?: string) => Promise<unknown>
  searchMessages?: SearchMessages
  onOpen: (e: Entry) => void
}) {
  const renderer = useRenderer()
  const { width, height } = useTerminalDimensions()
  const [entries, setEntries] = useState(initial)
  const [live, setLive] = useState(startLive)
  const [scouting, setScouting] = useState(false)
  const [diveAt, setDiveAt] = useState<number | null>(null)
  const divingRef = useRef(false)
  const [query, setQuery] = useState("")
  const [messageHits, setMessageHits] = useState<{
    query: string
    hits: Map<string, string>
  } | null>(null)
  // Backspacing and retyping repeat queries, and each one scans every transcript
  const searchCache = useRef(new Map<string, Map<string, string>>())
  const [searching, setSearching] = useState(false)
  const searchingRef = useRef(false)
  const [showPreview, setShowPreview] = useState(() => startPreview && width >= PREVIEW_MIN_WIDTH)
  const [focus, setFocusState] = useState<Focus>("list")
  const focusRef = useRef<Focus>("list")
  const setFocus = (f: Focus) => setFocusState((focusRef.current = f))
  const [dragging, setDragging] = useState<Focus | null>(null)
  // Where on the thumb the mouse took hold, in rows from its top
  const grabbed = useRef(0)
  const [selKey, setSelKey] = useState(() => keyOf(initial.find((e) => e.live) ?? initial[0]))
  // Keys can arrive before React re-renders; actions read the selection from here, not from render.
  const selKeyRef = useRef(selKey)
  const choose = (key: string) => {
    selKeyRef.current = key
    setSelKey(key)
    setOffset({ key, lines: 0 })
  }
  const [scroll, setScroll] = useState(0)
  const [offset, setOffset] = useState({ key: "", lines: 0 })
  // How far back the selected thread's preview reads, as a `previewAt` depth
  const [reach, setReach] = useState({ key: "", depth: 0 })
  const [confirming, setConfirmingState] = useState<Entry | null>(null)
  const [jumpPrompt, setJumpPrompt] = useState("")
  const pendingJump = useRef<(() => void) | null>(null)
  const confirmingRef = useRef<Entry | null>(null)
  const setConfirming = (e: Entry | null) => {
    confirmingRef.current = e
    setConfirmingState(e)
  }
  const [pendingCount, setPendingCount] = useState("")
  const countRef = useRef("")
  const addDigit = (d: number) => {
    if (d === 0 && !countRef.current) return
    countRef.current = (countRef.current + d).slice(0, 4)
    setPendingCount(countRef.current)
  }
  const takeCount = () => {
    const n = Number(countRef.current)
    countRef.current = ""
    setPendingCount("")
    return n
  }
  const [pins, setPins] = useState(readPins)
  const [complete, setComplete] = useState(!partial)
  const loadAll = useRef(partial)
  // Reloads read only what the view shows; the older threads come back on start and on `r`
  const refresh = usePoll(async () => {
    const scope = loadAll.current ? "all" : live ? "live" : "recent"
    const loaded = await load(scope)
    const since = scope === "all" ? null : scope === "recent" ? Date.now() - recentMs : Infinity
    setEntries((es) => mergeLoaded(es, loaded, since))
    if (scope !== "all") return
    loadAll.current = false
    setComplete(true)
  }, REFRESH_MS)
  const refreshAll = () => {
    loadAll.current = true
    return refresh()
  }
  const loadRest = useEffectEvent(() => {
    if (partial) void refresh().catch(() => {})
  })
  useEffect(() => loadRest(), [])
  const watchNow = usePoll(async () => {
    const seen = await watch()
    setEntries((es) => seen.merge(es))
    setScouting(seen.scouting)
  }, WATCH_MS)

  const shown = useMemo(() => {
    const rank = new Map(pins.map((key, i) => [key, i]))
    const pinRank = (e: Entry) => rank.get(keyOf(e)) ?? pins.length
    const ordered = live
      ? entries.filter((e) => e.live).toSorted(byAttention)
      : entries.toSorted((a, b) => pinRank(a) - pinRank(b))
    const hits = messageHits?.query === messageQuery(query) ? messageHits.hits : null
    // Threads that only match in their messages sort in by recency with the rest; the selection
    // follows its thread, so hits arriving late don't move it
    const inMessages = new Set<Entry>()
    const pool = ordered.slice(0, limit).filter((e) => {
      if (matches(e, query)) return true
      if (!hits?.has(keyOf(e))) return false
      inMessages.add(e)
      return true
    })
    return {
      sections: live ? [{ label: "running", entries: pool }] : sections(pool, recentMs, pins),
      inMessages,
    }
  }, [entries, query, live, limit, recentMs, pins, messageHits])
  const flat = useMemo(() => shown.sections.flatMap((s) => s.entries), [shown])
  const selIndex = Math.max(
    0,
    flat.findIndex((e) => keyOf(e) === selKey),
  )
  const sel = flat[selIndex] ?? null
  const rows: Row[] = []
  for (const s of shown.sections) {
    const folds = s.label === "older"
    const open = !folds || !!query || (sel !== null && s.entries.includes(sel))
    const header = { kind: "header" as const, label: s.label, count: s.entries.length }
    if (!live) rows.push(folds ? { ...header, folded: !open } : header)
    for (const entry of s.entries) if (open) rows.push({ kind: "entry", entry })
  }
  // Holds the older threads' place until they load
  if (!live && !complete) rows.push({ kind: "header", label: "older", count: null, folded: true })
  const selRow = rows.findIndex((r) => r.kind === "entry" && r.entry === sel)

  const fits = (from: number, to: number) => {
    let h = 0
    for (let i = from; i <= to; i++) h += rowHeight(rows[i]!)
    return h <= height - HEAD_ROWS - 1
  }
  let top = Math.min(scroll, Math.max(0, selRow - 1))
  while (top < selRow && !fits(top, selRow)) top++
  if (top !== scroll) setScroll(top)

  const selThread = sel?.thread ?? null
  const depth = reach.key === selKey ? reach.depth : 0
  // A title match previews its conversation, even when its messages match too
  const hit = sel && shown.inMessages.has(sel) ? messageHits?.hits.get(keyOf(sel)) : undefined
  const read = selThread && !hit ? turnsOf(selThread, depth) : null
  const turns = hit ? [{ fromUser: false, text: hit }] : (read?.turns ?? null)
  const { previewTextW } = layout(width, showPreview)
  const previewRows = height - HEAD_ROWS - 1
  const whole = read ? !read.more : false
  const previewed = turns ? previewLines(turns, previewTextW, whole, previewRows).length : 0
  const maxOffset = Math.max(0, previewed - previewRows)
  const lines = offset.key === selKey ? Math.min(offset.lines, maxOffset) : 0
  // Scrolled to the top of what's read, or it all fits: read further back. The offset counts from
  // the bottom, so the view holds still as older turns arrive above it.
  if (read?.more && showPreview && lines >= maxOffset) setReach({ key: selKey, depth: depth + 1 })
  const scrollPreview = (by: number) =>
    setOffset((o) => {
      const key = selKeyRef.current
      const from = o.key === key ? Math.min(o.lines, maxOffset) : 0
      return { key, lines: Math.max(0, Math.min(from + by, maxOffset)) }
    })
  const inPreview = () => focusRef.current === "preview" && showPreview
  // Moves down by `by` lines in the preview when it has focus, or runs `inList`
  const move = (by: number, inList: () => void) => (inPreview() ? scrollPreview(-by) : inList())
  const [note, flash] = useFlash()
  const reportSearchError = useEffectEvent((message: string) => flash(message))
  useEffect(() => {
    const phrase = messageQuery(query)
    if (!phrase || !searchMessages) return
    const cached = searchCache.current.get(phrase)
    if (cached) return setMessageHits({ query: phrase, hits: cached })
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void searchMessages(phrase, controller.signal)
        .then((hits) => {
          searchCache.current.set(phrase, hits)
          if (!controller.signal.aborted) setMessageHits({ query: phrase, hits })
        })
        .catch((e: unknown) => {
          if (!controller.signal.aborted) {
            setMessageHits({ query: phrase, hits: new Map() })
            reportSearchError(String(e))
          }
        })
    }, 300)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, searchMessages])
  const copyOut = (text: string | undefined, what: string) => {
    if (!text) return flash("no saved thread yet")
    void copy(text).then((ok) => flash(ok ? `copied ${what}` : "couldn't reach the clipboard"))
  }
  const [selecting, setSelecting] = useState<"list" | "preview" | null>(null)
  useSelectionDone((text) => {
    setSelecting(null)
    if (text)
      void copy(text).then((ok) => flash(ok ? "copied selection" : "couldn't reach the clipboard"))
  })

  const select = (i: number) => {
    const e = flat[Math.max(0, Math.min(i, flat.length - 1))]
    if (e) choose(keyOf(e))
  }
  const screen: Entry[] = []
  for (let i = top, h = 0; i < rows.length; i++) {
    h += rowHeight(rows[i]!)
    if (h > height - HEAD_ROWS - 1) break
    const r = rows[i]!
    if (r.kind === "entry") screen.push(r.entry)
  }
  const page = Math.max(1, screen.length)
  const selectEntry = (e: Entry | undefined) => e && choose(keyOf(e))
  const current = () => {
    const i = Math.max(
      0,
      flat.findIndex((e) => keyOf(e) === selKeyRef.current),
    )
    return { i, e: flat[i] ?? null }
  }
  const close = () => renderer.destroy()

  const { split, listW } = layout(width, showPreview)
  const listShown = !showPreview || split
  const go = (e: Entry, rexClientId?: string) => {
    divingRef.current = true
    const jumped = jump(e, rexClientId)
    if (reducedMotion || noColor || !listShown || listW < 30) return void jumped.finally(close)
    setDiveAt(now())
    void Promise.all([jumped, Bun.sleep(DIVE_MS)]).finally(close)
  }
  const goRemote = async (e: Entry) => {
    const host = e.live?.host
    if (!host || !e.live) return
    divingRef.current = true
    const client = await rexJumpClient(e.live.paneId).catch(() => null)
    divingRef.current = false
    if (!client) return flash(`couldn't identify a Rex app on ${host}`)
    if (!client.confirm) return go(e, client.id)
    pendingJump.current = () => go(e, client.id)
    setJumpPrompt(`Switch ${client.label} on ${host}?  y / esc`)
  }
  useTicker(diveAt == null ? 0 : FPS)
  let selY = HEAD_ROWS
  for (let i = top; i < selRow; i++) selY += rowHeight(rows[i]!)
  const senu: DivePlan | null = !noColor
    ? {
        t: diveAt == null ? null : now() - diveAt,
        perch: { x: listW - 5, y: RULE_ROW },
        target: { x: 3, y: selY },
      }
    : null

  useKeyboard((key) => {
    if (divingRef.current) return
    const switchApp = pendingJump.current
    if (switchApp) {
      pendingJump.current = null
      setJumpPrompt("")
      if (key.name === "y") switchApp()
      return
    }
    const pending = confirmingRef.current
    if (pending) {
      setConfirming(null)
      const target = pending.live
      if (key.name === "y" && target)
        void mux()
          .kill(target.paneId)
          .catch(() => false)
          .then((closed) => {
            if (!closed)
              flash(target.host ? `couldn't close pane on ${target.host}` : "couldn't close pane")
            return Promise.all([watchNow(), refresh()])
          })
      return
    }
    if (!searchingRef.current) return
    if (key.name === "escape") {
      setQuery("")
      setSearching((searchingRef.current = false))
    } else if (key.name === "return") setSearching((searchingRef.current = false))
    else if (key.name === "backspace") setQuery((q) => q.slice(0, -1))
    else if (key.sequence && key.sequence.length === 1 && !key.ctrl && key.sequence >= " ")
      setQuery((q) => q + key.sequence)
  })

  useBindings(
    () => ({
      enabled: () =>
        !searchingRef.current &&
        !confirmingRef.current &&
        !pendingJump.current &&
        !divingRef.current,
      bindings: keysFor(live, showPreview),
      commands: [
        { name: "quit", run: (n: number) => (n ? undefined : close()) },
        {
          name: "back",
          run: (n: number) => {
            if (n) return
            if (inPreview()) setFocus("list")
            else if (query) setQuery("")
            else close()
          },
        },
        {
          name: "move-down",
          run: (n: number) => move(n || 1, () => select(current().i + (n || 1))),
        },
        {
          name: "move-up",
          run: (n: number) => move(-(n || 1), () => select(current().i - (n || 1))),
        },
        { name: "first", run: () => move(-maxOffset, () => select(0)) },
        {
          name: "last",
          run: (n: number) => move(maxOffset, () => select(n ? n - 1 : flat.length - 1)),
        },
        { name: "search", run: () => setSearching((searchingRef.current = true)) },
        {
          name: "preview",
          run: () => {
            if (showPreview) setFocus("list")
            setShowPreview((s) => !s)
          },
        },
        {
          name: "refresh",
          run: () =>
            void Promise.all([watchNow(), refreshAll()]).then(
              () => flash("refreshed"),
              () => flash("couldn't refresh"),
            ),
        },
        { name: "live", run: () => setLive((l) => !l) },
        { name: "preview-older", run: (n: number) => scrollPreview(n || 1) },
        { name: "preview-newer", run: (n: number) => scrollPreview(-(n || 1)) },
        { name: "focus-preview", run: () => showPreview && setFocus("preview") },
        { name: "focus-list", run: () => setFocus("list") },
        {
          name: "other-up",
          run: (n: number) =>
            inPreview() ? select(current().i - (n || 1)) : scrollPreview(n || 1),
        },
        {
          name: "other-down",
          run: (n: number) =>
            inPreview() ? select(current().i + (n || 1)) : scrollPreview(-(n || 1)),
        },
        { name: "copy-id", run: () => copyOut(current().e?.thread?.sessionId, "session id") },
        {
          name: "copy-path",
          run: () => copyOut(current().e?.thread?.transcript, "transcript path"),
        },
        {
          name: "pin",
          run: () => {
            const { e } = current()
            if (!e?.thread) return flash("no saved thread yet")
            const next = togglePin(pins, keyOf(e))
            setPins(next)
            try {
              writePins(next)
              flash(next.length > pins.length ? "pinned" : "unpinned")
            } catch {
              flash("couldn't save pins")
            }
          },
        },
        {
          name: "kill",
          run: () => {
            const { e } = current()
            if (e?.live) setConfirming(e)
            else flash("not running")
          },
        },
        {
          name: "open",
          run: () => {
            const { e } = current()
            if (!e) return
            if (e.live?.host) return void goRemote(e)
            if (live && e.live) return go(e)
            // Said here, so a gone folder doesn't close the browser to report it
            if (!e.live && e.thread) {
              const cwd = resumeCwd(e)
              if (!existsSync(cwd)) return flash(`${cwd} no longer exists`)
            }
            onOpen(e)
            close()
          },
        },
        {
          name: "half-down",
          run: (n: number) => {
            const by = (n || 1) * Math.ceil((inPreview() ? previewRows : page) / 2)
            move(by, () => select(current().i + by))
          },
        },
        {
          name: "half-up",
          run: (n: number) => {
            const by = (n || 1) * Math.ceil((inPreview() ? previewRows : page) / 2)
            move(-by, () => select(current().i - by))
          },
        },
        {
          name: "page-down",
          run: (n: number) => {
            const by = (n || 1) * (inPreview() ? previewRows : page)
            move(by, () => select(current().i + by))
          },
        },
        {
          name: "page-up",
          run: (n: number) => {
            const by = (n || 1) * (inPreview() ? previewRows : page)
            move(-by, () => select(current().i - by))
          },
        },
        {
          name: "screen-top",
          run: (n: number) => selectEntry(screen[Math.min(n || 1, screen.length) - 1]),
        },
        {
          name: "screen-middle",
          run: () => selectEntry(screen[Math.floor((screen.length - 1) / 2)]),
        },
        {
          name: "screen-bottom",
          run: (n: number) => selectEntry(screen.at(-Math.min(n || 1, screen.length))),
        },
      ]
        .map((cmd) => ({ name: cmd.name, run: () => cmd.run(takeCount()) }))
        .concat(
          Array.from({ length: 10 }, (_, d) => ({ name: `count-${d}`, run: () => addDigit(d) })),
        ),
    }),
    [flat, top, page, maxOffset, live, width, showPreview, query, focus, pins],
  )

  const canvas = paint({
    rows,
    sel,
    top,
    width,
    height,
    query,
    searching,
    total: entries.length,
    showPreview,
    focus: showPreview ? focus : "list",
    turns,
    inMessages: shown.inMessages,
    mark: hit ? messageQuery(query) : "",
    whole,
    hiddenBelow: lines,
    dragging,
    note:
      note ||
      (searchMessages && messageQuery(query) && messageHits?.query !== messageQuery(query)
        ? "searching messages…"
        : ""),
    confirming,
    jumpPrompt,
    count: pendingCount,
    hints: useHints(),
    live,
    scouting,
    senu,
  })
  const onWheel = (event: MouseEvent) => {
    if (searchingRef.current || confirmingRef.current || pendingJump.current || divingRef.current)
      return
    const up = event.scroll?.direction === "up"
    if (showPreview && (!split || event.x >= listW)) scrollPreview(up ? WHEEL_LINES : -WHEEL_LINES)
    else select(current().i + (up ? -1 : 1))
  }
  // Pressing the thumb grabs it where it was held; pressing the track brings the thumb's middle there
  const track = height - HEAD_ROWS - 1
  const grab = (y: number, thumb: { size: number; at: number }, pressed: boolean) => {
    const t = y - HEAD_ROWS
    if (pressed)
      grabbed.current = t >= thumb.at && t < thumb.at + thumb.size ? t - thumb.at : thumb.size >> 1
    return t - grabbed.current
  }
  const heights = rows.map(rowHeight)
  const listTotal = heights.reduce((a, b) => a + b, 0)
  // The list scrolls under the thumb; the selection moves only to stay on screen
  const onListBar = (event: MouseEvent, pressed: boolean) => {
    if (listTotal <= track) return
    setDragging("list")
    setFocus("list")
    const thumb = thumbOf(
      track,
      listTotal,
      heights.slice(0, top).reduce((a, b) => a + b, 0),
    )
    const above = aboveAt(track, listTotal, thumb.size, grab(event.y, thumb, pressed))
    // The first row that starts that far down, short of where the last rows fill the screen
    let deepest = rows.length - 1
    while (deepest > 0 && fits(deepest - 1, rows.length - 1)) deepest--
    let first = 0
    for (let h = 0; first < deepest && h < above; h += heights[first++]!);
    let last = first
    while (last + 1 < rows.length && fits(first, last + 1)) last++
    const inView = (from: number) =>
      rows.slice(from, last + 1).flatMap((r) => (r.kind === "entry" ? [r.entry] : []))
    // The list keeps the row above the selection in view, so the top row itself isn't picked
    if (selRow <= first) selectEntry(inView(first + 1)[0] ?? inView(first)[0])
    else if (selRow > last) selectEntry(inView(first).at(-1))
    setScroll(first)
  }
  const onPreviewBar = (event: MouseEvent, pressed: boolean) => {
    if (!maxOffset) return
    setDragging("preview")
    setFocus("preview")
    const total = maxOffset + track
    const thumb = thumbOf(track, total, maxOffset - lines)
    const above = aboveAt(track, total, thumb.size, grab(event.y, thumb, pressed))
    setOffset({ key: selKeyRef.current, lines: maxOffset - above })
  }
  // Each pane is its own selectable view; a drag that starts in one turns the other off, since
  // OpenTUI widens a selection past the view it started in but only ever picks up selectable text.
  const bodyH = height - 1
  const listCols = showPreview ? (split ? listW : 0) : width - 1
  const previewFrom = split ? listW + 1 : 0
  return (
    <box
      width={width}
      height={height}
      flexDirection="column"
      onMouseScroll={onWheel}
      onMouseUp={() => setDragging(null)}
      onMouseDragEnd={() => setDragging(null)}
    >
      <box flexDirection="row" height={bodyH}>
        {listCols > 0 && (
          <box
            width={listCols}
            onMouseDown={() => {
              setSelecting("list")
              setFocus("list")
            }}
          >
            <CanvasView
              canvas={canvas.region(0, 0, listCols, bodyH)}
              selectable={selecting !== "preview"}
            />
          </box>
        )}
        {listCols > 0 && (
          <box
            width={1}
            onMouseDown={(e) => onListBar(e, true)}
            onMouseDrag={(e) => onListBar(e, false)}
            onMouseUp={() => setDragging(null)}
            onMouseDragEnd={() => setDragging(null)}
          >
            <CanvasView canvas={canvas.region(listCols, 0, 1, bodyH)} />
          </box>
        )}
        {showPreview && (
          <box
            width={width - previewFrom - 2}
            onMouseDown={() => {
              setSelecting("preview")
              setFocus("preview")
            }}
          >
            <CanvasView
              canvas={canvas.region(previewFrom, 0, width - previewFrom - 2, bodyH)}
              selectable={selecting !== "list"}
            />
          </box>
        )}
        {showPreview && (
          <box
            width={2}
            onMouseDown={(e) => onPreviewBar(e, true)}
            onMouseDrag={(e) => onPreviewBar(e, false)}
            onMouseUp={() => setDragging(null)}
            onMouseDragEnd={() => setDragging(null)}
          >
            <CanvasView canvas={canvas.region(width - 2, 0, 2, bodyH)} />
          </box>
        )}
      </box>
      <CanvasView canvas={canvas.region(0, bodyH, width, 1)} />
    </box>
  )
}

/** Resolves with the entry to open, or null when the browser was quit or already jumped to an agent. */
export async function runBrowser(
  initial: Entry[] | Promise<Entry[]>,
  opts: {
    load: Load
    watch: Watch
    live: boolean
    limit?: number
    preview: boolean
    recentMs: number
    partial?: boolean
    searchMessages?: SearchMessages
    jump: (e: Entry, rexClientId?: string) => Promise<unknown>
  },
): Promise<Entry | null> {
  let picked: Entry | null = null
  const app = Promise.resolve(initial).then((es) => (
    <Browser initial={es} {...opts} onOpen={(e) => (picked = e)} />
  ))
  await runApp(app, { useMouse: true, syncStartupSize: inRex() })
  return picked
}
