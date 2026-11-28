import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import { setTimeout } from "node:timers/promises"

import type { Config } from "~/config.ts"
import { allowedProfiles } from "~/privacy.ts"
import { profileKey } from "~/profiles.ts"
import { entries, readTranscript } from "~/search/scan.ts"
import { listEntries, type Entry } from "~/threads/entries.ts"
import type { Attention } from "~/threads/live/collect.ts"
import { mux } from "~/threads/live/mux.ts"
import { listThreads, type Thread } from "~/threads/thread.ts"

import { address, agentName, deliver, sender } from "./send.ts"
import { MessageStore, type Launch } from "./store.ts"

const SWEEP_MS = 1500
/** An older launch is the user's session by now, not a task someone waits on. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const RESULT_CHARS = 8000
/** Sweeps a child must stay quiet for, so a turn that just ended can still send its reply. */
const QUIET_SWEEPS = 2
/** Sweeps a child must stay blocked for; most approvals are answered or reviewed sooner. */
const BLOCKED_SWEEPS = 20
/** How long to look for an embedded Codex's thread in its pane; one stuck longer on a login or
 * first-run prompt is the user's to finish. */
const ATTACH_MS = 15 * 60_000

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

/** The last thing the session said, after `since`: the turn's final message, not every message
 * in it, as a delegated task's summary is. */
export function finalMessage(
  agent: Thread["agent"],
  transcript: string,
  since = 0,
): string | undefined {
  if (agent !== "claude" && agent !== "codex") return undefined
  let last: string | undefined
  try {
    for (const e of entries({ kind: agent, path: transcript }, readTranscript(transcript)))
      if (e.role === "assistant" && !(Date.parse(e.time) <= since)) last = e.text
  } catch {}
  return last
}

/** The records of the turn that took message `id`: from the record holding its ID to the next
 * turn's start. Claude also logs a message it holds while busy, as a queue-operation; only the
 * record that hands it to the model counts. A Claude turn resumed by its background work's
 * notification is still the same turn. */
export function requestTurn(agent: Launch["agent"], lines: string[], id: string) {
  const range = requestTurnRange(agent, lines, id)
  return range && lines.slice(range.start, range.end)
}

function requestTurnRange(agent: Launch["agent"], lines: string[], id: string) {
  const records = lines.map((line): TranscriptRecord | undefined => {
    try {
      return JSON.parse(line)
    } catch {
      return undefined
    }
  })
  const start = lines.findIndex((l, i) => l.includes(id) && records[i]?.type !== "queue-operation")
  if (start < 0) return undefined
  let ended = false
  for (let i = start + 1; i < lines.length; i++) {
    const r = records[i]
    if (!r) continue
    if (agent === "codex") {
      const type = r.type === "event_msg" ? r.payload?.type : undefined
      if (type === "task_complete") ended = true
      else if (type === "task_started" && ended) return { start, end: i }
      continue
    }
    if (
      (r.type === "system" && r.subtype === "turn_duration") ||
      (r.type === "assistant" && r.message?.stop_reason === "end_turn")
    )
      ended = true
    else if (r.type === "user" && ended) {
      const content = r.message?.content
      const tool = Array.isArray(content) && content.some((c) => c?.type === "tool_result")
      if (!tool && !JSON.stringify(content ?? "").includes("<task-notification>"))
        return { start, end: i }
    }
  }
  return { start, end: lines.length }
}

/** Starts a launched session's first prompt, before the name of the thread that launched it. */
export const LAUNCH_MARK = "[senu] From "

/** The last assistant message among transcript `lines`. */
export function lastMessage(agent: Launch["agent"], lines: string[]): string | undefined {
  let last: string | undefined
  for (const e of entries({ kind: agent, path: "" }, Buffer.from(lines.join("\n"))))
    if (e.role === "assistant") last = e.text
  return last
}

/** A finished turn's final message, cut to fit; or why there is none. */
export function resultText(how: Ending, session: string, last: string | undefined): string {
  if (!last) return `It left no final message; read_thread ${session} shows what it did.`
  const cut = last.length > RESULT_CHARS
  return cut
    ? `${last.slice(0, RESULT_CHARS)}\n\n[cut here; read_thread ${session} has the rest]`
    : last
}

/** One line before a result or automatic reply, in place of a message's usual header. */
export function resultHeader(
  kind: "Result" | "Reply",
  from: Pick<Thread, "agent" | "profile" | "sessionId" | "title">,
  how: Ending,
  id: string,
  replyTo: string[] = [],
  /** The parent was told the child was waiting on the user */
  nudged = false,
): string {
  const state = how === "exited" ? "exited" : "still open"
  return `[senu] ${kind} from ${agentName(from.agent)} ${JSON.stringify(from.title.slice(0, 80))} (${address(from as Thread)}, ${state}), message ${id}${replyTo.length ? `, in reply to ${replyTo.join(" and ")}` : ""}.${nudged ? " It is no longer waiting on the user." : ""}`
}

/** Whether to tell the parent now that its child is waiting on the user: after it stayed blocked,
 * unless its transcript shows the turn over. A parent waiting on the child would only read the
 * notice once the wait ends, often after the result, so it is held until then. */
export const stuck = (
  state: Attention | undefined,
  blocked: number,
  finished = false,
  awaited = false,
) => state === "blocked" && blocked + 1 >= BLOCKED_SWEEPS && !finished && !awaited

export const stuckText = (from: Pick<Thread, "agent" | "title">, location: string) =>
  `[senu] ${agentName(from.agent)} ${JSON.stringify(from.title.slice(0, 80))} is waiting on the user in ${location} (an approval or an answer); tell the user if its result matters.`

/** The requests among `asked` that arrived during the launch turn. A question that reaches a child
 * mid-turn joins that turn, so the launch's result answers it too. */
export function sharedRequests(
  agent: Launch["agent"],
  lines: string[],
  asked: { message_id: string }[],
): string[] {
  const launch = requestTurnRange(agent, lines, LAUNCH_MARK)
  if (!launch) return []
  return asked.flatMap((r) => {
    const turn = requestTurnRange(agent, lines, r.message_id)
    return turn && turn.start >= launch.start && turn.start < launch.end && turn.end === launch.end
      ? [r.message_id]
      : []
  })
}

function transcriptLines(path: string): string[] {
  try {
    return readTranscript(path).toString("utf8").split("\n")
  } catch {
    return []
  }
}

/** The thread a launch whose child isn't known yet is running, found by the pane it opened in,
 * as `launch_agent` finds it. */
export const attachable = (l: Pick<Launch, "pane_id" | "profile">, live: Entry[]) =>
  live.find((e) => e.thread && e.live?.paneId === l.pane_id && e.thread.profile === l.profile)
    ?.thread

/** One pass over `from`'s launches. Returns whether any still owes a result. */
async function sweepLaunches(
  config: Config,
  from: Thread,
  store: MessageStore,
  quiet: Map<string, number>,
  blocked: Map<string, number>,
  attaching: Set<string>,
) {
  const host = mux()
  const unseen = store
    .launchesBy(address(from))
    .filter(
      (l) =>
        !l.child &&
        attaching.has(l.launch_id) &&
        l.state === "open" &&
        l.mux === host.name &&
        Date.now() - l.created_at < ATTACH_MS,
    )
  let starting = false
  if (unseen.length) {
    const profiles = allowedProfiles(config).filter((p) =>
      unseen.some((l) => l.profile === profileKey(p)),
    )
    const { entries: live } = await listEntries(profiles, false, "live")
    for (const l of unseen) {
      const thread = attachable(l, live)
      if (thread) {
        store.launchUpdate(l.launch_id, "ready", address(thread))
        attaching.delete(l.launch_id)
      } else if (await host.exited(l.pane_id)) {
        if (store.claimLaunch(l.launch_id)) {
          store.launchUpdate(l.launch_id, "exited")
          try {
            const screen = await host.screen(l.pane_id).catch(() => "")
            await deliver(
              from,
              `[senu] ${agentName(l.agent)} exited in ${l.location} before Senu could find its session.${screen ? `\n\n${screen}` : ""}`,
            )
            store.launchResult(l.launch_id, "claimed", "reported")
          } catch {
            store.launchResult(l.launch_id, "claimed", "failed")
          }
        }
        attaching.delete(l.launch_id)
      } else {
        starting = true
      }
    }
  }
  const owed = store
    .launchesBy(address(from))
    .filter(
      (l): l is typeof l & { child: string } =>
        !!l.child &&
        l.state !== "opening" &&
        (l.result === null || l.result === "claimed") &&
        Date.now() - l.created_at < MAX_AGE_MS,
    )
  for (const l of owed.filter((o) => o.replied && o.result === null))
    store.launchResult(l.launch_id, null, "replied")
  // A report that was sent counts as a reply, so a claim still here was never delivered. A
  // launch on another multiplexer is that one's caller to watch.
  const waiting = owed.filter((o) => !o.replied && o.mux === host.name)
  if (!waiting.length) return starting
  const profiles = allowedProfiles(config).filter((p) =>
    waiting.some((l) => l.profile === profileKey(p)),
  )
  const { entries: live } = await listEntries(profiles, false, "live")
  for (const l of waiting) {
    const entry = live.find((e) => e.thread && e.live && address(e.thread) === l.child)
    // A daemon-hosted Codex that no pane could be matched to still has its transcript
    const thread = entry?.thread ?? listThreads(profiles, { ids: new Set([l.child]) }).threads[0]
    const lines = thread ? transcriptLines(thread.transcript) : []
    const turn = requestTurn(l.agent, lines, LAUNCH_MARK)
    const finished =
      !!thread && turnEnded(l.agent, turn ? turn.join("\n") : transcriptTail(thread.transcript))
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
    const wasBlocked = blocked.get(l.launch_id) ?? 0
    blocked.set(l.launch_id, entry?.live?.state === "blocked" ? wasBlocked + 1 : 0)
    // Not a result: sent outside the store, so a wait for the real one stays open
    if (
      !how &&
      stuck(entry?.live?.state, wasBlocked, finished, store.awaiting(address(from), l.child)) &&
      store.launchNudged(l.launch_id)
    )
      await deliver(from, stuckText(child, l.location)).catch(() => {})
    // Claimed first, so two servers for one parent never both report it
    if (!how || !store.claimLaunch(l.launch_id)) continue
    const last = turn
      ? lastMessage(l.agent, turn)
      : thread && finalMessage(l.agent, thread.transcript, l.created_at)
    const text = resultText(how, session, last)
    const replyTo = l.message_id ?? undefined
    const asked = store.openRequests(address(from), l.created_at).filter((r) => r.to === l.child)
    const answers = last && asked.length ? sharedRequests(l.agent, lines, asked) : []
    const header = (id: string) =>
      resultHeader(
        "Result",
        child,
        how,
        id,
        [...(replyTo ? [replyTo] : []), ...answers],
        !!l.nudged,
      )
    // One result answers every request in its turn: sent as the reply to one a wait is on, so
    // that wait takes it rather than the parent getting it twice, and pinned for the rest
    const sharing = [...(replyTo ? [replyTo] : []), ...answers]
    const answering = sharing.find((id) => store.waited(id)) ?? sharing[0]
    try {
      await store.send(
        l.child,
        address(from),
        text,
        answering,
        (id) => deliver(from, `${header(id)}\n${text}`),
        { alsoAnswers: sharing.filter((id) => id !== answering) },
      )
      for (const id of answers) store.closeRequest(id, "replied")
      store.launchResult(l.launch_id, "claimed", "reported")
    } catch {
      // The parent can't be reached, and nobody else is waiting on this
      store.launchResult(l.launch_id, "claimed", "failed")
    }
  }
  return true
}

/** One pass over `from`'s requests: a request's reply is the final message of the turn that took
 * it, unless the recipient replied with send_message first. */
async function sweepRequests(
  config: Config,
  from: Thread,
  store: MessageStore,
  quiet: Map<string, number>,
  found: Map<string, Thread | undefined>,
) {
  const open = store.openRequests(address(from), Date.now() - MAX_AGE_MS)
  if (!open.length) return false
  const profiles = allowedProfiles(config)
  const groups = new Map<
    string,
    { to: Thread; ids: string[]; answer?: { how: Ending; text: string } }
  >()
  for (const r of open) {
    if (!found.get(r.to))
      found.set(r.to, listThreads(profiles, { ids: new Set([r.to]) }).threads[0])
    const to = found.get(r.to)
    if (to?.agent !== "claude" && to?.agent !== "codex") continue
    const lines = transcriptLines(to.transcript)
    const range = requestTurnRange(to.agent, lines, r.message_id)
    const turn = range && lines.slice(range.start, range.end)
    const last = turn && lastMessage(to.agent, turn)
    const finished = !!last && turnEnded(to.agent, turn.join("\n"))
    const wasQuiet = quiet.get(r.message_id) ?? 0
    quiet.set(r.message_id, finished ? wasQuiet + 1 : 0)
    const how = ending(false, finished, wasQuiet)
    const key = range ? `${r.to}:${range.end}` : r.message_id
    const group = groups.get(key) ?? { to, ids: [] }
    group.ids.push(r.message_id)
    if (how && !group.answer) group.answer = { how, text: resultText(how, to.sessionId, last) }
    groups.set(key, group)
  }
  for (const { to, ids, answer } of groups.values()) {
    if (!answer || !store.claimRequests(ids)) continue
    const { how, text } = answer
    const answering = ids.find((id) => store.waited(id)) ?? ids[0]!
    try {
      await store.send(
        address(to),
        address(from),
        text,
        answering,
        (id) => deliver(from, `${resultHeader("Reply", to, how, id, ids)}\n${text}`),
        { alsoAnswers: ids.filter((id) => id !== answering) },
      )
      for (const id of ids) store.closeRequest(id, "replied")
    } catch {
      for (const id of ids) store.closeRequest(id, "failed")
    }
  }
  return true
}

/** One pass over what `from` is owed. Returns whether anything still is. */
export async function sweep(
  config: Config,
  from: Thread,
  quiet: Map<string, number>,
  blocked = new Map<string, number>(),
  found = new Map<string, Thread | undefined>(),
  attaching = new Set<string>(),
) {
  const store = new MessageStore()
  try {
    const launches = await sweepLaunches(config, from, store, quiet, blocked, attaching)
    const requests = await sweepRequests(config, from, store, quiet, found)
    return launches || requests
  } finally {
    store.close()
  }
}

/** Sweeps slow down once the caller has asked for nothing new for this long. */
const SLOW_AFTER_MS = 10 * 60_000
const SLOW_SWEEP_MS = 15_000
/** Failed sweeps in a row after which a watch stops, until the caller's next call resumes it */
const MAX_ERRORS = 10

/** How long to wait before the next sweep, or undefined to stop after `errors` failed sweeps in
 * a row. */
export function sweepDelay(errors: number, idleMs: number): number | undefined {
  if (errors >= MAX_ERRORS) return undefined
  return errors || idleMs > SLOW_AFTER_MS ? SLOW_SWEEP_MS : SWEEP_MS
}

/** Each watched caller, with when it last asked for something to be watched */
const watching = new Map<string, { since: number; revision: number; attaching: Set<string> }>()

/** Watches what `from` is owed, launch results and request replies, from its own MCP server
 * until nothing is. */
export function watchResults(config: Config, from: Thread, attachLaunch?: string) {
  const key = address(from)
  const known = watching.get(key)
  if (known) {
    known.since = Date.now()
    known.revision++
    if (attachLaunch) known.attaching.add(attachLaunch)
    return
  }
  // Only a launch opened by this server may learn its address from its pane. After a restart,
  // the pane may have been reused, so persisted addressless launches stay unresolved.
  const watch = {
    since: Date.now(),
    revision: 0,
    attaching: new Set(attachLaunch ? [attachLaunch] : []),
  }
  watching.set(key, watch)
  const quiet = new Map<string, number>()
  const blocked = new Map<string, number>()
  const found = new Map<string, Thread | undefined>()
  void (async () => {
    try {
      for (let errors = 0; ;) {
        const revision = watch.revision
        try {
          if (!(await sweep(config, from, quiet, blocked, found, watch.attaching))) {
            // A call during the sweep may have added work after the store was read.
            if (revision !== watch.revision) continue
            break
          }
          errors = 0
        } catch {
          errors++
        }
        const delay = sweepDelay(errors, Date.now() - watch.since)
        if (delay === undefined) break
        await setTimeout(delay, undefined, { ref: false })
      }
    } finally {
      watching.delete(key)
    }
  })()
}

/** Picks the watch back up after an MCP server restart, once the caller is known. */
export async function resumeWatch(config: Config, threadId?: string) {
  watchResults(config, await sender(config, process.env, process.ppid, threadId))
}
