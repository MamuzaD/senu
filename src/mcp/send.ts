import { readdirSync, readFileSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"

import type { Config } from "~/config.ts"
import { allowedProfiles } from "~/privacy.ts"
import { profileKey } from "~/profiles.ts"
import { listEntries, type Entry, type Live } from "~/threads/entries.ts"
import { mux } from "~/threads/live/mux.ts"
import { parentCodexThreads, type Holder } from "~/threads/running.ts"
import { listThreads, threadKey, type Thread } from "~/threads/thread.ts"
import { printHelp } from "~/ui/help.ts"

import { watchResults } from "./children.ts"
import { deliverCodex } from "./codex.ts"
export { deliverCodex } from "./codex.ts"

import { MessageStore, type Launch } from "./store.ts"

export const address = (t: Thread) => threadKey(t.profile, t.sessionId)

export const agentLocation = (live: Live) =>
  `${live.session}:${live.windowIndex}${live.paneIndex === undefined ? "" : `.${live.paneIndex}`}`

const offPaneReason = (h: Holder) =>
  `held by ${h.command} (pid ${h.pid}) outside every ${mux().name} pane`

const sharedTitleReason = (panes: Live[]) =>
  `its title is shown by several ${mux().name} windows (${panes.map(agentLocation).join(", ")}), so which one runs it is unclear`

/** A running agent as list_agents shows it; idle_s counts from its transcript's last write. */
export const peer = (e: Entry & { thread: Thread; live: Live }, now = Date.now()) => ({
  to: address(e.thread),
  agent: e.agent,
  profile: e.thread.profile,
  cwd: e.cwd,
  title: e.title,
  state: e.live.state,
  idle_s: Math.max(0, Math.round((now - e.updatedMs) / 1000)),
  mux: mux().name,
  location: agentLocation(e.live),
})

export async function announce(config: Config, version: string, threadId?: string) {
  const from = await sender(config, process.env, process.ppid, threadId)
  const store = new MessageStore()
  try {
    store.announce(address(from), version)
  } finally {
    store.close()
  }
}

export async function listAgents(config: Config, threadId?: string) {
  const profiles = allowedProfiles(config)
  const { entries, failed, offPane, sharedTitle } = await listEntries(profiles, false, "live")
  const self = await sender(config, process.env, process.ppid, threadId).then(
    address,
    () => undefined,
  )
  const store = new MessageStore()
  const versions = store.versions()
  const launched = new Map(
    (self ? store.launchesBy(self) : []).flatMap((l) => (l.child ? [[l.child, l] as const] : [])),
  )
  store.close()
  const child = (to: string) => {
    const launch = launched.get(to)
    if (!launch) return {}
    return {
      launched_by_you: true,
      ...(launch.message_id ? { message_id: launch.message_id, replied: !!launch.replied } : {}),
    }
  }
  return {
    agents: entries.flatMap((e) =>
      e.live && e.thread && (e.agent === "claude" || e.agent === "codex")
        ? [
            {
              ...peer({ ...e, thread: e.thread, live: e.live }),
              senu: versions.get(address(e.thread)),
              ...(address(e.thread) === self ? { self: true } : {}),
              ...child(address(e.thread)),
            },
          ]
        : [],
    ),
    unreachable: listThreads(
      profiles.filter((p) => p.kind === "claude" || p.kind === "codex"),
      { ids: new Set(offPane.keys()) },
    ).threads.map((t) => ({
      to: address(t),
      agent: t.agent,
      profile: t.profile,
      cwd: t.cwd,
      title: t.title,
      reason: sharedTitle.has(address(t))
        ? sharedTitleReason(sharedTitle.get(address(t))!)
        : offPaneReason(offPane.get(address(t))!),
    })),
    failed,
  }
}

export async function sender(
  config: Config,
  env = process.env,
  parentPid = process.ppid,
  threadId?: string,
): Promise<Thread> {
  const ids = new Set(
    threadId === undefined
      ? [env.CODEX_THREAD_ID, env.CLAUDE_CODE_SESSION_ID, env.CLAUDE_SESSION_ID].filter(Boolean)
      : [threadId],
  )
  const allowed = allowedProfiles(config, env)
  const profiles = threadId === undefined ? allowed : allowed.filter((p) => p.kind === "codex")
  const keys = ids.size
    ? new Set(profiles.flatMap((p) => [...ids].map((id) => threadKey(profileKey(p), id!))))
    : await parentCodexThreads(profiles, parentPid)
  const { threads: matches } = listThreads(profiles, { ids: keys })
  if (matches.length !== 1)
    throw new Error(
      "Cannot identify the sending session. Supply MCP threadId metadata, or the helper must inherit CODEX_THREAD_ID or CLAUDE_CODE_SESSION_ID and its profile environment, or have a direct Codex parent owning exactly one user thread.",
    )
  return matches[0]!
}

export const agentName = (agent: Thread["agent"]) =>
  ({ codex: "Codex", claude: "Claude", opencode: "OpenCode", antigravity: "Antigravity" })[agent]

/** A watched question carries its ID so Senu can find the turn that took it. A CLI question
 * gives the recipient an explicit reply address. */
export function messageText(
  from: Thread,
  text: string,
  id: string,
  replyTo?: string,
  note = false,
  watch = true,
): string {
  const thread = `${agentName(from.agent)}'s thread ${JSON.stringify(from.title.slice(0, 80))}`
  const header = replyTo
    ? `Reply from ${thread} (${address(from)}), in reply to ${replyTo}.`
    : note
      ? `Note from ${thread} (${address(from)}), which you launched; its result comes when it finishes.`
      : watch
        ? `Question from ${thread} (${address(from)}), message ${id}. Your final message is the reply.`
        : `Question from ${thread}.\nMessage ID: ${id}\nReply to: ${address(from)}\nReply via send_message with that address as to and the message ID as reply_to.`
  return `[senu] ${header}\n${text}`
}

export function claudeSocket(target: Thread): string {
  for (const name of readdirSync(join(target.home, "sessions"))) {
    if (!name.endsWith(".json")) continue
    try {
      const r = JSON.parse(readFileSync(join(target.home, "sessions", name), "utf8"))
      if (r.sessionId !== target.sessionId || typeof r.messagingSocketPath !== "string") continue
      process.kill(r.pid, 0)
      return r.messagingSocketPath
    } catch {}
  }
  throw new Error("Claude session is gone or its messaging socket is missing")
}

/** Whether a socket accepts a connection; closes it without sending anything. */
export function listening(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path)
    socket.setTimeout(1000, () => {
      socket.destroy()
      resolve(false)
    })
    socket.once("error", () => resolve(false))
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
  })
}

export async function deliverClaude(path: string, text: string, sessionId?: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path)
    socket.setTimeout(5000, () => socket.destroy(new Error("Claude socket timed out")))
    socket.once("error", reject)
    socket.once("connect", () =>
      socket.end(
        JSON.stringify({
          type: "user",
          ...(sessionId ? { session_id: sessionId } : {}),
          message: { role: "user", content: text },
        }) + "\n",
      ),
    )
    socket.once("finish", () => {
      socket.destroy()
      resolve()
    })
  })
}

export function rateLimiter(max: number, windowMs: number, message: string, now = Date.now) {
  let times: number[] = []
  /** Takes a slot, returning how to give it back */
  return () => {
    const at = now()
    times = times.filter((t) => at - t < windowMs)
    if (times.length >= max) throw new Error(message)
    times.push(at)
    return () => {
      const i = times.lastIndexOf(at)
      if (i >= 0) times.splice(i, 1)
    }
  }
}

export const sendLimiter = (now = Date.now) =>
  rateLimiter(
    10,
    60_000,
    "Send rate limit reached: 10 sends a minute. Wait before sending again.",
    now,
  )
const takeSend = sendLimiter()

/** Hands `content` to a running session and says how it was taken. */
export async function deliver(target: Thread, content: string): Promise<string> {
  if (target.agent === "claude") {
    await deliverClaude(claudeSocket(target), content, target.sessionId)
    return "handed to Claude Code"
  }
  return deliverCodex(target, content)
}

/** The launch that started `from`: by its address, or else by the pane it runs in, which is all
 * an embedded Codex carries from its launch until its thread is found. */
export function launchFor(
  store: MessageStore,
  from: Pick<Thread, "profile" | "sessionId">,
  paneId: string | undefined,
  muxName?: string,
): Launch | undefined {
  return (
    store.launchOf(threadKey(from.profile, from.sessionId)) ??
    (paneId ? store.launchIn(muxName ?? mux().name, paneId, from.profile) : undefined)
  )
}

/** Whether the store has `to` as a session `parent` launched. A child whose address isn't known
 * yet has no `to` to match. */
export function launchedBy(store: MessageStore, parent: string, to: string): boolean {
  const launch = store.launchOf(to)
  return !!launch?.child && launch.child === to && launch.parent === parent
}

/** Where a message goes and what it answers. A launched session's result is its final message,
 * or a reply to its launch's message; anything else it sends its parent without waiting is a
 * progress note, which answers nothing and asks nothing. A capped child's sends are pre-approved,
 * and Claude's allow rules can't limit a tool by its arguments, so the limit to its parent and
 * the agents it launched is kept here; `launchedIt` says whether the store has `to` as one. */
export function addressed(
  launch: Pick<Launch, "parent" | "capped"> | undefined,
  to: string | undefined,
  replyTo: string | undefined,
  waitMs: number | undefined,
  launchedIt: (to: string) => boolean = () => false,
): { to: string; note: boolean } {
  if (to === undefined) {
    if (!launch)
      throw new Error(
        "Give a to address; only a session started with launch_agent can leave it out",
      )
    to = launch.parent
  }
  if (launch?.capped && to !== launch.parent && !launchedIt(to))
    throw new Error(
      `A session launched with capped permissions can message only the session that launched it, ${launch.parent}, and the agents it launched`,
    )
  return { to, note: launch?.parent === to && replyTo === undefined && waitMs === undefined }
}

export async function sendMessage(
  config: Config,
  to: string | undefined,
  message: string,
  replyTo?: string,
  waitMs?: number,
  signal?: AbortSignal,
  threadId?: string,
  /** From an agent's own MCP server, which can watch for the reply */
  watch = false,
) {
  if (!message.trim()) throw new Error("Message is empty")
  const from = await sender(config, process.env, process.ppid, threadId)
  const profiles = allowedProfiles(config)
  const { entries, offPane } = await listEntries(profiles, false, "live")
  const pane = entries.find((e) => e.live && e.thread && address(e.thread) === address(from))?.live
  const lookup = new MessageStore()
  let where: ReturnType<typeof addressed>
  try {
    const launch = launchFor(lookup, from, pane?.paneId)
    where = addressed(launch, to, replyTo, waitMs, (t) => launchedBy(lookup, address(from), t))
  } finally {
    lookup.close()
  }
  const { note } = where
  to = where.to
  const target = entries.find((e) => e.live && e.thread && address(e.thread) === to)?.thread
  if (!target) {
    if (!/^[^:]+:[^:]+$/.test(to))
      throw new Error("Address must be profile:session, as the running agents list gives it")
    if (!profiles.some((p) => to.startsWith(`${profileKey(p)}:`)))
      throw new Error("Target's profile is outside the allowed profiles")
    const holder = offPane.get(to)
    throw new Error(
      holder
        ? `Target is ${offPaneReason(holder)}`
        : "Target is not running; list the running agents for current addresses",
    )
  }
  if (address(from) === address(target)) throw new Error("Choose another session")
  if (target.agent !== "claude" && target.agent !== "codex")
    throw new Error("Messaging supports Claude and Codex only")
  const store = new MessageStore()
  try {
    if (replyTo !== undefined) store.checkReply(address(from), address(target), replyTo)
    takeSend()
    const request = watch && replyTo === undefined && !note
    const sent = await store.send(
      address(from),
      address(target),
      message,
      replyTo,
      (id) => deliver(target, messageText(from, message, id, replyTo, note, watch)),
      { waitMs, request },
    )
    // A new question, not an answer: the turn it starts ends with its reply
    if (request) watchResults(config, from)
    if (waitMs === undefined) return sent
    const waited = await store
      .waitForReply(sent.message_id, address(from), profiles.map(profileKey), waitMs, signal)
      .catch(() => ({
        timed_out: true,
        reply: null,
        warning:
          "The send already ran. Senu could not finish waiting. Use wait_for_reply with message_id.",
      }))
    return { ...sent, ...waited }
  } finally {
    store.close()
  }
}

const HELP = `usage: senu send [flags] <address> <message>

Sends a message to a running Claude or Codex session. The address is profile:session, as listed by senu threads --live --json.

  --reply-to id  reply to this message
`

export async function sendCommand(args: string[], config: Config): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    await printHelp(process.stdout, HELP)
    return 0
  }
  const positional: string[] = []
  let replyTo: string | undefined
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--reply-to" && args[i + 1] && !replyTo) replyTo = args[++i]
    else positional.push(args[i]!)
  }
  if (positional.length !== 2) {
    await printHelp(process.stderr, HELP)
    return 2
  }
  try {
    console.log(JSON.stringify(await sendMessage(config, positional[0], positional[1]!, replyTo)))
    return 0
  } catch (e) {
    console.error(`senu send: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
}
