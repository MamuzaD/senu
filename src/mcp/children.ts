import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import { setTimeout } from "node:timers/promises"

import type { Config } from "~/config.ts"
import { allowedProfiles } from "~/privacy.ts"
import { profileKey } from "~/profiles.ts"
import { readThread } from "~/search/read.ts"
import { listEntries } from "~/threads/entries.ts"
import type { Attention } from "~/threads/live/collect.ts"
import { mux } from "~/threads/live/mux.ts"
import { listThreads, type Thread } from "~/threads/thread.ts"

import { address, deliver, messageText, sender } from "./send.ts"
import { MessageStore, type Launch } from "./store.ts"

const SWEEP_MS = 5000
/** An older launch is the user's session by now, not a task someone waits on. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const RESULT_CHARS = 8000
/** Sweeps a child must stay quiet for, so a turn that just ended can still send its reply. */
const QUIET_SWEEPS = 2
/** How long a claimed report may stay unfinished before another sweep takes it over */
const CLAIM_MS = 60_000
/** Sweeps a child must stay blocked for; most approvals are answered or reviewed sooner. */
const BLOCKED_SWEEPS = 6

export type Ending = "exited" | "idle"

/** Whether a child that hasn't replied has stopped: its pane's command exited, or its transcript
 * has shown a finished turn for `QUIET_SWEEPS` sweeps. */
export function ending(exited: boolean, finished: boolean, quiet: number): Ending | undefined {
  if (exited) return "exited"
  return finished && quiet + 1 >= QUIET_SWEEPS ? "idle" : undefined
}

/** How long background work may hold back a report; a server left running never finishes. */
const BACKGROUND_MS = 10 * 60_000

interface TranscriptRecord {
  type?: string
  subtype?: string
  timestamp?: string
  content?: unknown
  payload?: { type?: string }
  message?: { stop_reason?: string; content?: unknown }
  toolUseResult?: { backgroundTaskId?: unknown; agentId?: unknown; status?: unknown }
}

/** Whether a session's latest turn is over, by its own transcript rather than its screen: a turn
 * that pauses between tools has written no ending. Codex brackets a turn with task_started and
 * task_complete. Claude closes one with a turn_duration record, or in older versions an
 * end_turn message; a user record after that is the next turn. A Claude turn that ended with a
 * background command or agent still running resumes when it finishes, so it isn't over yet. */
export function turnEnded(agent: Launch["agent"], tail: string, now = Date.now()): boolean {
  const records = tail.split("\n").flatMap((line): TranscriptRecord[] => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
  if (agent === "codex") {
    const last = records.findLast(
      (r) => r.type === "event_msg" && /^task_(started|complete)$/.test(r.payload?.type ?? ""),
    )
    return last?.payload?.type === "task_complete"
  }
  const end = records.findLastIndex(
    (r) =>
      (r.type === "system" && r.subtype === "turn_duration") ||
      r.type === "assistant" ||
      r.type === "user",
  )
  const last = records[end]
  if (!last || last.type === "user") return false
  if (last.type === "assistant" && last.message?.stop_reason !== "end_turn") return false
  const running = new Set<string>()
  for (const r of records) {
    const started = r.toolUseResult
    const id =
      started?.backgroundTaskId ?? (started?.status === "async_launched" ? started.agentId : "")
    if (typeof id === "string" && id) running.add(id)
    const text =
      typeof r.content === "string" ? r.content : JSON.stringify(r.message?.content ?? "")
    for (const [, done] of text.matchAll(/<task-id>([^<]+)<\/task-id>/g)) running.delete(done!)
  }
  const endedAt = Date.parse(last.timestamp ?? "")
  return !running.size || (Number.isFinite(endedAt) && now - endedAt > BACKGROUND_MS)
}

const TAIL_BYTES = 512 * 1024

/** The end of a transcript; a turn's last records are small, whatever came before them. */
export function transcriptTail(path: string): string {
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
    const size = fstatSync(fd).size
    const bytes = Buffer.alloc(Math.min(size, TAIL_BYTES))
    readSync(fd, bytes, 0, bytes.length, size - bytes.length)
    return bytes.toString("utf8")
  } catch {
    return ""
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function resultText(how: Ending, session: string, last: string | undefined): string {
  const head =
    how === "exited"
      ? "Senu: this session exited without sending its result."
      : "Senu: this session ended its turn without sending its result. It is still open and can take messages."
  if (!last) return `${head} It left no message; read_thread ${session} shows what it did.`
  const cut = last.length > RESULT_CHARS
  return `${head} Its last message:\n\n${cut ? last.slice(0, RESULT_CHARS) : last}${cut ? `\n\n[cut here; read_thread ${session} has the rest]` : ""}`
}

/** Whether to tell the parent its child is waiting on the user: once, after it stayed blocked. */
export const stuck = (state: Attention | undefined, blocked: number) =>
  state === "blocked" && blocked + 1 >= BLOCKED_SWEEPS

export const stuckText = (location: string) =>
  `Senu: this session has been waiting on the user, for an approval or an answer, in ${location}. It can't continue until someone responds there, and an agent's message can't approve it. Tell the user if its result matters.`

/** The child's latest turn when the assistant wrote it; a session that hasn't answered has none. */
function lastMessage(config: Config, launch: Launch & { child: string }): string | undefined {
  try {
    const session = launch.child.slice(launch.profile.length + 1)
    const turn = readThread(config, { session, profile: [launch.profile] }).turns.at(-1)
    return turn?.role === "assistant" ? turn.text : undefined
  } catch {
    return undefined
  }
}

/** One pass over `from`'s launches. Returns whether any still owes a result. */
export async function sweep(
  config: Config,
  from: Thread,
  quiet: Map<string, number>,
  blocked = new Map<string, number>(),
) {
  const store = new MessageStore()
  try {
    const owed = store
      .launchesBy(address(from))
      .filter(
        (l): l is typeof l & { child: string } =>
          !!l.child &&
          (l.result === null || l.result === "claimed") &&
          Date.now() - l.created_at < MAX_AGE_MS,
      )
    for (const l of owed.filter((o) => o.replied && o.result === null))
      store.launchResult(l.launch_id, null, "replied")
    // A report that was sent counts as a reply, so a claim still here was never delivered
    const waiting = owed.filter((o) => !o.replied)
    // An embedded Codex's thread is only known once its pane is ready
    const starting = store
      .launchesBy(address(from))
      .some((l) => !l.child && l.state === "open" && Date.now() - l.created_at < MAX_AGE_MS)
    if (!waiting.length) return starting
    const host = mux()
    const profiles = allowedProfiles(config).filter((p) =>
      waiting.some((l) => l.profile === profileKey(p)),
    )
    const { entries } = await listEntries(profiles, false, "live")
    for (const l of waiting) {
      if (l.mux !== host.name) continue
      const entry = entries.find((e) => e.thread && e.live && address(e.thread) === l.child)
      // A daemon-hosted Codex that no pane could be matched to still has its transcript
      const thread = entry?.thread ?? listThreads(profiles, { ids: new Set([l.child]) }).threads[0]
      const finished = !!thread && turnEnded(l.agent, transcriptTail(thread.transcript))
      const wasQuiet = quiet.get(l.launch_id) ?? 0
      const how = ending(await host.exited(l.pane_id), finished, wasQuiet)
      quiet.set(l.launch_id, finished ? wasQuiet + 1 : 0)
      const session = l.child.slice(l.profile.length + 1)
      const child = {
        agent: l.agent,
        profile: l.profile,
        sessionId: session,
        title: entry?.title || thread?.title || `launched in ${l.location}`,
      }
      const header = (text: string, id: string, replyTo?: string) =>
        messageText(child as Thread, text, id, replyTo)
      const wasBlocked = blocked.get(l.launch_id) ?? 0
      blocked.set(l.launch_id, entry?.live?.state === "blocked" ? wasBlocked + 1 : 0)
      // Not a result: sent outside the store, so a wait for the real one stays open
      if (!how && stuck(entry?.live?.state, wasBlocked) && store.launchNudged(l.launch_id))
        await deliver(from, header(stuckText(l.location), crypto.randomUUID())).catch(() => {})
      // Claimed first, so two servers for one parent never both report it
      if (!how || !store.claimLaunch(l.launch_id, CLAIM_MS)) continue
      const text = resultText(how, session, lastMessage(config, l))
      try {
        await store.send(l.child, address(from), text, l.message_id ?? undefined, (id) =>
          deliver(from, header(text, id, l.message_id ?? undefined)),
        )
        store.launchResult(l.launch_id, "claimed", "reported")
      } catch {
        // The parent can't be reached, and nobody else is waiting on this
        store.launchResult(l.launch_id, "claimed", "failed")
      }
    }
    return true
  } finally {
    store.close()
  }
}

const watching = new Set<string>()

/** Watches `from`'s launches from its own MCP server until none owes a result. */
export function watchChildren(config: Config, from: Thread) {
  const key = address(from)
  if (watching.has(key)) return
  watching.add(key)
  const quiet = new Map<string, number>()
  const blocked = new Map<string, number>()
  void (async () => {
    try {
      while (await sweep(config, from, quiet, blocked).catch(() => true))
        await setTimeout(SWEEP_MS, undefined, { ref: false })
    } finally {
      watching.delete(key)
    }
  })()
}

/** Picks the watch back up after an MCP server restart, once the caller is known. */
export async function resumeWatch(config: Config, threadId?: string) {
  watchChildren(config, await sender(config, process.env, process.ppid, threadId))
}
