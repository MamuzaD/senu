import { classify } from "~/detect/engine.ts"
import type { Agent, AgentState } from "~/detect/manifest.ts"
import { AgentCache, capturePanes, listPanes, tmux, type AgentPane } from "~/detect/panes.ts"

/** The status bar's states: `done` is the daemon's "finished while you weren't looking". */
export type Attention = "blocked" | "error" | "working" | "done" | "idle"

/** What wants you most sorts first. */
export const PRIORITY: Record<Attention, number> = {
  blocked: 4,
  error: 3,
  done: 2,
  working: 1,
  idle: 0,
}

export interface AgentRow {
  windowId: string
  session: string
  windowIndex: number
  windowName: string
  /** The pane the row stands for: the one killing it closes. */
  paneId: string
  agent: Agent
  state: Attention
  /** Last activity in the window, epoch seconds. */
  activity: number
  label: string
  /** Whether the state came from the daemon (`watch`) or from classifying the screen now (`live`). */
  source: "watch" | "live"
  host?: string | undefined
}

export type PaneRow = AgentRow & { active: boolean }

/** An `@ai_state` value, or null when there's none (or it's not one senu writes). */
export function attentionOf(raw: string): Attention | null {
  return Object.hasOwn(PRIORITY, raw) ? (raw as Attention) : null
}

/** A captured screen's last `lines` lines, with runs of blank lines cut to one, as on a dead
 * tmux pane, whose output sits a screen above its exit line. */
export const screenTail = (out: string, lines = 15) =>
  out
    .trimEnd()
    .replace(/\n(\s*\n){2,}/g, "\n\n")
    .split("\n")
    .slice(-lines)
    .join("\n")

export const liveAttention = (s: AgentState): Attention => (s === "unknown" ? "idle" : s)

// ---------------------------------------------------------------- the daemon

import { HEARTBEAT_OPTION } from "~/watch/daemon.ts"
export { HEARTBEAT_OPTION }
export const HEARTBEAT_STALE_SECONDS = 10

export type Daemon = "alive" | "dead" | "unknown"

/** The daemon's health from its heartbeat; `unknown` when it doesn't stamp one. */
export function daemonFrom(heartbeat: string, nowSeconds: number): Daemon {
  const beat = Number(heartbeat.trim())
  if (!heartbeat.trim() || !Number.isFinite(beat)) return "unknown"
  return nowSeconds - beat <= HEARTBEAT_STALE_SECONDS ? "alive" : "dead"
}

/**
 * Trust the window's `@ai_state`? Only if it has one and the daemon isn't
 * known to be dead. With no `@ai_state` (no daemon, or a window it hasn't
 * polled yet) the pane is classified live.
 */
export const trustsState = (aiState: string, daemon: Daemon) =>
  daemon !== "dead" && attentionOf(aiState) !== null

// ------------------------------------------------------------------- labels

/** Status glyphs and spinners agents put in front of the task in their title. */
const TITLE_JUNK = /^[\s✳✻✽✶✢·•●○◯⏵➤➜»›*◐-◓⠀-⣿]+/u

/** The task an agent advertises in its title, or null if the title says nothing useful. */
export function titleTask(title: string, agent: Agent, session: string): string | null {
  let t = title.replace(TITLE_JUNK, "").trim()
  if (agent === "codex") {
    // Codex titles itself `<task> | <dir>`, or just `<dir>` before a thread has a name
    const bar = t.lastIndexOf(" | ")
    t = bar >= 0 ? t.slice(0, bar).trim() : ""
    if (/^action required$/i.test(t)) return null
  } else if (agent === "opencode") {
    // OpenCode titles itself `OC | <session>`, or `OpenCode` before a session starts
    t = t.startsWith("OC | ") ? t.slice(5).trim() : t === "OpenCode" ? "" : t
  } else if (agent === "antigravity") {
    if (/^(?:antigravity|agy)$/i.test(t)) return null
  } else if (t === "Claude Code") return null
  return t && t !== session ? t : null
}

const CODEX_PROMPT = /^›\s+(\S.*?)\s*$/

/**
 * Codex's last user message, read off its screen: the last `› …` line that an
 * agent turn follows (a `•` bullet, a `─` separator or a `└` result). That
 * skips the input box and its greyed hints ("Ask Codex to do anything")
 * whether Codex is busy or settled.
 */
export function codexTask(screen: string): string | null {
  const lines = screen.split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = CODEX_PROMPT.exec(lines[i]!)
    if (!m) continue
    const after = lines.slice(i + 1)
    if (after.some((a) => a.startsWith("•") || a.startsWith("─") || a.trimStart().startsWith("└")))
      return m[1]!
  }
  return null
}

/** A row's label: Claude's task from its title; Codex's last prompt, then its title; else the window's name. */
export function labelFor(p: AgentPane, screen: string | null): string {
  if (p.agent === "codex") {
    const prompt = screen ? codexTask(screen) : null
    if (prompt) return prompt
  }
  return titleTask(p.oscTitle, p.agent, p.session) ?? (p.windowName || String(p.windowIndex))
}

// ----------------------------------------------------------- fold and sort

/** Rank rows: attention first, then the most recent activity. */
interface Ranked {
  state: Attention
  activity: number
  host?: string | undefined
  session: string
  windowIndex: number
}

const byLocation = (a: Ranked, b: Ranked) =>
  (a.host ?? "").localeCompare(b.host ?? "") ||
  a.session.localeCompare(b.session) ||
  a.windowIndex - b.windowIndex

export const byAttention = (a: Ranked, b: Ranked) =>
  PRIORITY[b.state] - PRIORITY[a.state] ||
  (a.state === "working" ? byLocation(a, b) : b.activity - a.activity)

export const sortRows = <T extends Ranked>(rows: T[]): T[] => rows.toSorted(byAttention)

/**
 * One row per window: the pane that wants you most stands for it (the active
 * pane on a tie), carrying the window's newest activity.
 */
export function foldWindows(rows: PaneRow[]): AgentRow[] {
  const byWindow = new Map<string, PaneRow>()
  for (const r of rows) {
    const key = JSON.stringify([r.host, r.windowId])
    const best = byWindow.get(key)
    if (!best) byWindow.set(key, r)
    else {
      const d = PRIORITY[r.state] - PRIORITY[best.state]
      const winner = d > 0 || (d === 0 && r.active && !best.active) ? r : best
      byWindow.set(key, { ...winner, activity: Math.max(r.activity, best.activity) })
    }
  }
  return sortRows([...byWindow.values()].map(({ active: _, ...r }) => r))
}

// ------------------------------------------------------------------ collect

/** Scrollback read for a Codex label, above the visible screen. */
const LABEL_HISTORY = 200

export interface Collected {
  rows: PaneRow[]
  panes: Pick<AgentPane, "id" | "cwd">[]
  daemon: Daemon
}

const seen = (p: AgentPane) => `${p.windowActivity}\x1f${p.oscTitle}`

/**
 * Collects the rows once a second, doing as little as it can: a pane's agent
 * is looked up when its command changes or its runtime cache expires, and a
 * pane is only captured again once its window has done something since. It
 * remembers each pane's last live state, too, so a rule
 * that says "leave the state alone" (a transcript viewer, a menu) can.
 */
export class Collector {
  private agents = new AgentCache()
  /** pane → its last live state, and the window activity and title it was read at */
  private live = new Map<string, { seen: string; state: AgentState }>()
  /** pane → its Codex label, and the window activity it was read at */
  private labels = new Map<string, { seen: string; label: string }>()

  async collect(): Promise<Collected> {
    const [panes, beat] = await Promise.all([
      listPanes(),
      tmux("show-options", "-gqv", HEARTBEAT_OPTION),
    ])
    const daemon = daemonFrom(beat.out, Date.now() / 1000)
    const agents = await this.agents.identify(panes)
    const perWindow = Map.groupBy(agents, (p) => p.windowId)
    // `@ai_state` is the window's, so it only speaks for a window's sole agent
    const soleAgent = (p: AgentPane) => perWindow.get(p.windowId)!.length === 1
    const watched = (p: AgentPane) => soleAgent(p) && trustsState(p.aiState, daemon)
    const classifying = agents.filter((p) => !watched(p))
    const reading = classifying.filter((p) => this.live.get(p.id)?.seen !== seen(p))
    const relabel = agents.filter(
      (p) => p.agent === "codex" && this.labels.get(p.id)?.seen !== seen(p),
    )
    const [screens, scrollback] = await Promise.all([
      capturePanes(reading.map((p) => p.id)),
      capturePanes(
        relabel.map((p) => p.id),
        LABEL_HISTORY,
      ),
    ])

    for (const p of reading) {
      const screen = screens.get(p.id) ?? ""
      const d = classify(
        p.agent,
        { screen, oscTitle: p.oscTitle },
        this.live.get(p.id)?.state ?? null,
      )
      this.live.set(p.id, { seen: seen(p), state: d.state })
    }
    for (const p of relabel)
      this.labels.set(p.id, { seen: seen(p), label: labelFor(p, scrollback.get(p.id) ?? null) })

    const rows = agents.map((p) => {
      const w = watched(p)
      return {
        windowId: p.windowId,
        session: p.session,
        windowIndex: p.windowIndex,
        windowName: p.windowName,
        paneId: p.id,
        agent: p.agent,
        state: w ? attentionOf(p.aiState)! : liveAttention(this.live.get(p.id)!.state),
        activity: p.windowActivity || 0,
        label: p.agent === "codex" ? this.labels.get(p.id)!.label : labelFor(p, null),
        source: w ? ("watch" as const) : ("live" as const),
        active: p.active,
      }
    })

    const ids = new Set(agents.map((p) => p.id))
    for (const m of [this.live, this.labels])
      for (const id of m.keys()) if (!ids.has(id)) m.delete(id)
    return { rows: sortRows(rows), panes: agents.map(({ id, cwd }) => ({ id, cwd })), daemon }
  }
}
