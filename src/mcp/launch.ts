import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { setTimeout } from "node:timers/promises"

import type { Config, Profile } from "~/config.ts"
import { expandHome, home } from "~/paths.ts"
import { allowedProfiles } from "~/privacy.ts"
import { profileKey } from "~/profiles.ts"
import { listEntries, type Live } from "~/threads/entries.ts"
import { mux, type Mux, type Spawned } from "~/threads/live/mux.ts"
import { inProfile } from "~/threads/resume.ts"
import { threadKey, type Thread } from "~/threads/thread.ts"

import { LAUNCH_MARK, watchResults } from "./children.ts"
import { codexPolicy, inside, readRollout } from "./codex-policy.ts"
import {
  CEILINGS,
  CodexDaemonUnavailable,
  codexWorkspaceRoots,
  discardCodex,
  prepareCodex,
  threadLevel,
} from "./codex.ts"
import { callerUnplaced } from "./daemon.ts"
import {
  address,
  agentLocation,
  agentName,
  claudeSocket,
  listening,
  rateLimiter,
  sender,
} from "./send.ts"
import { MessageStore, type Launch } from "./store.ts"

export interface LaunchInput {
  agent: "claude" | "codex"
  message: string
  cwd?: string | undefined
  model?: string | undefined
  wait_ms?: number | undefined
  request_id?: string | undefined
}

/** tmux refuses a command over 16 KB, and the footer and environment ride along. */
export const MAX_MESSAGE_BYTES = 12_000
const WAIT_MS = 30_000

// A backstop for loops; retries with a request_id don't count
const takeLaunch = rateLimiter(
  10,
  60 * 60_000,
  "Launch rate limit reached: 10 launches an hour. Wait before launching again.",
)

/** Returns the launch a key already started, so a retry doesn't open a second agent. A launch
 * that fails before anything opens is forgotten. */
export function remember<T>(
  started: Map<string, Promise<T>>,
  key: string | undefined,
  start: () => Promise<T>,
): Promise<T> {
  const known = key === undefined ? undefined : started.get(key)
  if (known) return known
  const launch = start()
  if (key !== undefined) {
    started.set(key, launch)
    launch.catch(() => started.delete(key))
  }
  return launch
}

/** This server's launches, by caller and request_id. */
const launches = new Map<string, Promise<Started>>()

/** The reply tool as Claude names it; `senu mcp install` registers the server as senu. */
export const REPLY_TOOL = "mcp__senu__send_message"

/** The flags that hold an embedded Codex to `ceiling`, checked by how its thread would rank. */
export function embeddedCap(ceiling: 0 | 1 | 2, readOnly = ceiling === 0): string[] {
  const thread = {
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: {
      type: readOnly ? "readOnly" : "workspaceWrite",
      networkAccess: false,
      writableRoots: [],
    },
  }
  if (threadLevel(thread) > ceiling)
    throw new Error("An embedded Codex can't be held to its caller's permissions")
  return [
    "-s",
    readOnly ? "read-only" : "workspace-write",
    "-a",
    thread.approvalPolicy,
    "-c",
    "sandbox_workspace_write.writable_roots=[]",
    "-c",
    "sandbox_workspace_write.network_access=false",
    "-c",
    `approvals_reviewer="${thread.approvalsReviewer}"`,
  ]
}

export function launchArgs(
  agent: LaunchInput["agent"],
  o: {
    message: string
    model?: string | undefined
    sessionId?: string
    socketPath?: string
    /** Claude's --permission-mode */
    mode?: string | undefined
    /** The furthest an embedded Codex may act, on `CEILINGS`' scale */
    ceiling?: 0 | 1 | 2 | undefined
  },
): string[] {
  if (agent === "codex") {
    const model = o.model ? ["-m", o.model] : []
    // Without a prepared thread on the shared daemon, the session runs its own server, capped
    // by the flags it has always taken, with the profile's extra roots, network and automatic
    // reviewer turned off as the daemon path refuses them. 2 is held to 1.
    if (!o.sessionId || !o.socketPath) {
      const cap = o.ceiling === undefined ? [] : embeddedCap(o.ceiling)
      return ["--no-daemon", ...cap, ...model, "--", o.message]
    }
    return ["--remote", `unix://${o.socketPath}`, ...model, "resume", o.sessionId, "--", o.message]
  }
  return [
    ...(o.sessionId ? ["--session-id", o.sessionId] : []),
    ...(o.mode ? ["--permission-mode", o.mode] : []),
    // Reporting back shouldn't wait on the user; sendMessage holds a capped child to its parent
    "--allowed-tools",
    REPLY_TOOL,
    ...(o.model ? ["--model", o.model] : []),
    "--",
    o.message,
  ]
}

/** Names the agent and thread the first prompt came from. Senu returns the child's final message and
 * routes its send_message to the parent, so the child needs no address or instructions. */
export const launchFooter = (from: Thread) =>
  `\n\n${LAUNCH_MARK}${agentName(from.agent)}'s thread ${JSON.stringify(from.title.slice(0, 80))}`

/** Claude asks before working in a folder until it, or a folder above it, is trusted. */
export function claudeTrusted(claudeHome: string, cwd: string): boolean {
  const file =
    claudeHome === join(home, ".claude")
      ? join(home, ".claude.json")
      : join(claudeHome, ".claude.json")
  let projects: Record<string, { hasTrustDialogAccepted?: boolean }> = {}
  try {
    projects = JSON.parse(readFileSync(file, "utf8")).projects ?? {}
  } catch {}
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (projects[dir]?.hasTrustDialogAccepted) return true
    if (dirname(dir) === dir) return false
  }
}

/** The caller's profile name with the requested kind, so a restricted caller stays in its own
 * profiles. */
export function launchProfile(
  profiles: Profile[],
  caller: string,
  agent: LaunchInput["agent"],
): Profile {
  const name = profiles.find((p) => profileKey(p) === caller)?.name
  if (name === undefined) throw new Error(`The caller's profile ${caller} is not allowed`)
  const profile = profiles.find((p) => p.kind === agent && p.name === name)
  if (!profile) throw new Error(`No ${agent} profile named ${name}, the caller's profile name`)
  return profile
}

async function reachable(t: Thread): Promise<boolean> {
  if (t.agent !== "claude") return true
  try {
    return await listening(claudeSocket(t))
  } catch {
    return false
  }
}

/** How far each Claude mode acts without asking, on the scale `CEILINGS` uses for Codex; 3 is
 * unrestricted. */
const CLAUDE_LEVELS: Record<string, 0 | 1 | 2 | 3> = {
  plan: 0,
  manual: 0,
  default: 0,
  dontAsk: 0,
  acceptEdits: 1,
  auto: 2,
  bypassPermissions: 3,
}

/** The furthest a Codex launched by a Claude in `mode` may act; none for a caller that is
 * unrestricted or records no mode. */
export function claudeCeiling(mode: string | undefined): 0 | 1 | 2 | undefined {
  const level = mode === undefined ? 3 : CLAUDE_LEVELS[mode]!
  return level === 3 ? undefined : level
}

/** The mode for a Claude launched by a Codex under `policy`, as `codexPolicy` gives it. Claude
 * has no sandbox, so this is the nearest mode, not the same confinement: a workspace caller's
 * child edits and asks the user for the rest, or runs in auto when the caller's requests are
 * reviewed automatically (`CEILINGS[2]`, as `auto` is on `CLAUDE_LEVELS`), or asks for every
 * edit and command when the caller's approval policy is untrusted, the strictest. A read-only
 * caller's child, or one whose policy can't be read, can only plan. */
export function claudeModeUnder(policy: () => Record<string, unknown>): string | undefined {
  let read: Record<string, unknown>
  try {
    read = policy()
  } catch {
    return "plan"
  }
  if (read.default_permissions === ":danger-full-access") return undefined
  if (read.default_permissions !== ":workspace") return "plan"
  if (read.approval_policy === "untrusted") return "manual"
  const reviewed = CEILINGS[2]
  return read.approval_policy === reviewed.approval_policy &&
    read.approvals_reviewer === reviewed.approvals_reviewer
    ? "auto"
    : "acceptEdits"
}

/** A Claude caller's current permission mode, from the latest one its transcript records, so
 * what it launches is held to it. The record is written at startup and on each change, so the
 * whole transcript is read; other records can quote its name, so only the parsed type counts.
 * A caller with no record, or a mode this doesn't know, launches nothing. */
export function claudeMode(transcript: string): string {
  let mode: unknown
  for (const line of transcript.split("\n").toReversed()) {
    if (!line.includes("permission-mode")) continue
    try {
      const record = JSON.parse(line)
      if (record.type !== "permission-mode") continue
      mode = record.permissionMode
      break
    } catch {}
  }
  if (typeof mode !== "string" || !Object.hasOwn(CLAUDE_LEVELS, mode))
    throw new Error("Cannot read the caller's Claude permission mode, so nothing was launched")
  // Settings and transcripts call the asking mode default; the flag calls it manual
  return mode === "default" ? "manual" : mode
}

/** The folders a Claude caller works in: its cwd and the additionalDirectories its user and
 * project settings grant. A directory added with --add-dir isn't recorded anywhere this can
 * read, so it doesn't count. */
export function claudeRoots(claudeHome: string, cwd: string): string[] {
  const files = [
    join(claudeHome, "settings.json"),
    join(cwd, ".claude", "settings.json"),
    join(cwd, ".claude", "settings.local.json"),
  ]
  return [
    cwd,
    ...files.flatMap((file) => {
      try {
        const dirs: unknown = JSON.parse(readFileSync(file, "utf8")).permissions
          ?.additionalDirectories
        return Array.isArray(dirs)
          ? dirs.filter((d) => typeof d === "string").map((d) => resolve(cwd, expandHome(d)))
          : []
      } catch {
        return []
      }
    }),
  ]
}

/** Whether `path` is one of `roots` or inside one, after following links. */
export function within(path: string, roots: string[]): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p)
    } catch {
      return undefined
    }
  }
  const target = real(path)
  return (
    target !== undefined &&
    roots.some((root) => {
      const base = real(root)
      return base !== undefined && inside(target, base)
    })
  )
}

/** Refuses a model Codex's cache doesn't list, which would otherwise fail on the first turn.
 * Without a cache there's nothing to check against. */
export function checkCodexModel(codexHome: string, model: string) {
  let models: { slug: string; visibility?: string }[]
  try {
    models = JSON.parse(readFileSync(join(codexHome, "models_cache.json"), "utf8")).models
  } catch {
    return
  }
  if (!Array.isArray(models) || models.some((m) => m.slug === model)) return
  const listed = models.filter((m) => m.visibility === "list").map((m) => m.slug)
  throw new Error(`Codex has no model ${model}; choose one of ${listed.join(", ")}`)
}

// Rex names sessions by label, which several can share, but its pane ids carry the session's id
const sessionOf = (l: Live) =>
  l.paneId.includes("/") ? l.paneId.slice(0, l.paneId.lastIndexOf("/")) : l.session

/** The pane to open a child beside. A daemon-hosted Codex is placed by its title, so another
 * window with the same title leaves it unplaced; any of them will do when they share a session,
 * since the child only opens in the caller's session. */
export function callerPane(
  placed: Live | null | undefined,
  shared: Live[],
  title: string,
  muxName: string,
): Live {
  if (placed) return placed
  const [first] = shared
  if (first && shared.every((l) => l.host === first.host && sessionOf(l) === sessionOf(first)))
    return first
  if (first)
    throw new Error(
      `Can't tell which ${muxName} window runs the caller: ${shared.map(agentLocation).join(", ")} all show its title "${title}". Close the ones that aren't the caller and try again.`,
    )
  throw new Error(`Launching needs the caller to run in a ${muxName} pane`)
}

export async function launchAgent(
  config: Config,
  input: LaunchInput,
  signal?: AbortSignal,
  threadId?: string,
) {
  if (new TextEncoder().encode(input.message).length > MAX_MESSAGE_BYTES)
    throw new Error(
      `Message is over ${MAX_MESSAGE_BYTES / 1000} KB. Put a long brief in a file and give its path.`,
    )
  const from = await sender(config, process.env, process.ppid, threadId)
  const key = input.request_id && `${address(from)} ${input.request_id}`
  const deadline = Date.now() + (input.wait_ms ?? WAIT_MS)
  const holdUntil = input.wait_ms === undefined ? undefined : deadline
  const started = await remember(
    launches,
    key,
    async () =>
      (key && restoreLaunch(config, key)) || openLaunch(config, input, from, key, holdUntil),
  )
  const knewAddress = !!started.to
  if (knewAddress) watchResults(config, from)
  const ready = await awaitReady(started, Math.max(0, deadline - Date.now()), signal)
  if (!knewAddress && !started.restored && !started.unrecorded && !started.exited)
    watchResults(config, from, started.to ? undefined : started.launch_id)
  if (holdUntil === undefined || !started.message_id || started.unrecorded) return ready
  const profiles = allowedProfiles(config).map(profileKey)
  try {
    const store = new MessageStore()
    try {
      return await awaitResult(
        store,
        ready,
        started.message_id,
        address(from),
        profiles,
        deadline,
        signal,
      )
    } finally {
      store.close()
    }
  } catch {
    return {
      ...ready,
      ...(ready.ready ? { timed_out: true } : {}),
      warning: "Senu could not check for the result. Use wait_for_reply with message_id.",
    }
  }
}

/** After a launch is ready, waits until `deadline` for its result: the child's final message or
 * a reply to the launch. Taken by this wait, it isn't also delivered as a message. A launch that
 * isn't ready releases the replies held for the wait. */
export async function awaitResult<T extends { ready: boolean }>(
  store: MessageStore,
  ready: T,
  messageId: string,
  parent: string,
  profiles: string[],
  deadline: number,
  signal?: AbortSignal,
): Promise<
  T & { timed_out?: boolean; reply?: { message_id: string; from: string; text: string } }
> {
  try {
    if (!ready.ready) {
      store.endWait(messageId, deadline)
      return ready
    }
    const waited = await store.waitForReply(
      messageId,
      parent,
      profiles,
      Math.max(1, deadline - Date.now()),
      signal,
    )
    return {
      ...ready,
      timed_out: waited.timed_out,
      ...(waited.reply ? { reply: waited.reply } : {}),
    }
  } catch {
    // The session is open, so this is a result not had yet, never an error
    return ready.ready ? { ...ready, timed_out: true } : ready
  }
}

/** Best effort: the store records a launch, and the launch must not fail for its sake. */
function inStore<T>(run: (store: MessageStore) => T): T | undefined {
  let store: MessageStore | undefined
  try {
    store = new MessageStore()
    return run(store)
  } catch {
    return undefined
  } finally {
    store?.close()
  }
}

/** A launch an earlier MCP server opened under this key. Keep an addressless launch so a retry
 * never opens another, but its saved pane alone cannot identify the original session. A key
 * this can't look up, or whose launch this server can't check, is an error, so nothing opens. */
export function restoreLaunch(config: Config, key: string): Started | undefined {
  const store = new MessageStore()
  let row: Launch | null
  try {
    row = store.launchFor(key)
  } finally {
    store.close()
  }
  if (!row) return undefined
  const host = mux()
  const profile = allowedProfiles(config).find((p) => profileKey(p) === row.profile)
  if (!profile || row.mux !== host.name)
    throw new Error(
      `This request_id already launched ${agentName(row.agent)} under ${row.profile} on ${row.mux}${row.location ? ` in ${row.location}` : ""}, which this server can't check${profile ? "" : " since that profile is no longer allowed"}. Use a new request_id to launch again.`,
    )
  return {
    host,
    profile,
    launch_id: row.launch_id,
    opened: { paneId: row.pane_id, location: row.location },
    to: row.child ?? undefined,
    message_id: row.message_id ?? undefined,
    // An exited row is one launch_agent reported as exiting before it could take messages
    reached: !!row.child && (row.state === "ready" || row.state === "gone"),
    restored: true,
    exited: row.state === "exited",
    ...(row.state === "opening"
      ? {
          unrecorded:
            "Senu was opening this session when its record stopped, so whether its window opened is unknown, and its result won't be delivered. Do not launch again: check list_agents, and read_thread for its result.",
        }
      : {}),
    shown: { agent: row.agent, profile: row.profile, cwd: row.cwd, mux: row.mux },
  }
}

interface Started {
  launch_id: string
  host: Mux
  profile: Profile
  opened: Spawned
  /** Known from the start, except for an embedded Codex, whose thread is whatever appears in
   * the new pane. Retries match it and the pane, so a new session in the same window (Codex's
   * /new) is never taken for this one. */
  to: string | undefined
  /** Whether the session was ever reachable */
  reached: boolean
  /** A saved pane alone cannot identify an addressless launch after a restart. */
  restored?: boolean
  /** It exited before it was reachable, and launch_agent reported that. A persisted exit can be
   * reported without inspecting a possibly reused pane. */
  exited?: boolean
  /** Where its window opened was never recorded, so it can't be checked or watched, though its
   * record still holds it to its caller */
  unrecorded?: string
  /** For wait_for_reply; absent when the child's address wasn't known before it opened */
  message_id: string | undefined
  shown: { agent: LaunchInput["agent"]; profile: string; cwd: string; mux: string }
}

export async function openLaunch(
  config: Config,
  input: LaunchInput,
  from: Thread,
  key: string | undefined,
  holdUntil: number | undefined,
): Promise<Started> {
  const profiles = allowedProfiles(config)
  const profile = launchProfile(profiles, from.profile, input.agent)
  const cwd = resolve(from.cwd, input.cwd ?? ".")
  if (!existsSync(cwd)) throw new Error(`${cwd} does not exist`)
  const callerRoots =
    from.agent === "codex" ? await codexWorkspaceRoots(from.home, from.sessionId) : undefined
  // Read once, so the child's policy and a Claude child's mode come from the same record
  const rollout =
    from.agent === "codex"
      ? await readRollout(from.transcript).catch((e: unknown) =>
          e instanceof Error ? e : new Error(String(e)),
        )
      : undefined
  const callerPolicy = (at: string) => {
    if (rollout === undefined || rollout instanceof Error) throw rollout
    return codexPolicy(rollout, at, callerRoots)
  }
  const policy = input.agent === "codex" && from.agent === "codex" ? callerPolicy(cwd) : {}
  // A child never starts with more freedom than its caller has
  const callerMode =
    from.agent === "claude" ? claudeMode(readFileSync(from.transcript, "utf8")) : undefined
  const ceiling = claudeCeiling(callerMode)
  // A Claude child acts as a Codex caller's sandbox would, unrestricted only under full access
  const codexMode =
    from.agent === "codex" ? claudeModeUnder(() => callerPolicy(from.cwd)) : undefined
  const mode =
    input.agent !== "claude" ? undefined : from.agent === "claude" ? callerMode : codexMode
  // Modes and sandboxes are scoped to the child's cwd, so a restricted caller keeps it in its own
  const unrestricted = from.agent === "claude" ? ceiling === undefined : codexMode === undefined
  const roots =
    from.agent === "claude" ? claudeRoots(from.home, from.cwd) : [from.cwd, ...(callerRoots ?? [])]
  if (!unrestricted && !within(cwd, roots))
    throw new Error(
      `${cwd} is outside the folders the caller may work in, so a child there would have more access than the caller`,
    )
  if (input.agent === "claude" && !claudeTrusted(profile.home, cwd))
    throw new Error(
      `Claude would stop at its trust prompt in ${cwd}. Ask the user to open Claude there under ${profileKey(profile)} once and trust the folder.`,
    )
  if (input.agent === "codex" && input.model) checkCodexModel(profile.home, input.model)
  if (callerUnplaced())
    throw new Error(
      "Can't tell which terminal runs this Codex thread: Codex's shared app-server started senu, and no single Rex tab or tmux pane shows the thread's title. Try again once its title shows.",
    )
  const host = mux()
  const { entries: running, sharedTitle } = await listEntries(profiles, false, "live")
  const near = callerPane(
    running.find((e) => e.thread && address(e.thread) === address(from))?.live,
    sharedTitle.get(address(from)) ?? [],
    from.title,
    host.name,
  )

  // A launch that opens nothing gives its slot back
  const release = takeLaunch()
  try {
    let prepared: Awaited<ReturnType<typeof prepareCodex>> | undefined
    if (input.agent === "codex")
      try {
        prepared = await prepareCodex(
          profile.home,
          cwd,
          policy,
          input.model,
          from.agent === "codex" ? { inherited: policy } : ceiling,
        )
      } catch (error) {
        // Only the shared daemon can hold a caller's policy; other callers leave the defaults
        if (from.agent === "codex" || !(error instanceof CodexDaemonUnavailable)) throw error
      }
    const sessionId = input.agent === "claude" ? randomUUID() : prepared?.sessionId
    const to = sessionId && threadKey(profileKey(profile), sessionId)
    // A reply is matched to its launch by the child's address, which an embedded Codex lacks
    // until it appears; that launch reports back to the caller's address without a message ID.
    const message_id = to && randomUUID()
    const args = launchArgs(input.agent, {
      ...input,
      ...(prepared ? { socketPath: prepared.socketPath } : {}),
      message: input.message + launchFooter(from),
      ...(sessionId ? { sessionId } : {}),
      mode,
      ceiling,
    })
    const launch = inProfile({ agent: input.agent, home: profile.home, cwd }, args)
    const shown = { agent: input.agent, profile: profileKey(profile), cwd, mux: host.name }
    const launch_id = randomUUID()
    const store = new MessageStore()
    let opened: Spawned
    try {
      if (Buffer.byteLength(JSON.stringify(launch)) > 16_000)
        throw new Error("The launch prompt exceeds the terminal command limit")
      // Recorded before the window opens: a child is held to its caller and watched only by its
      // record, and its request_id can't open a second one
      try {
        store.recordLaunch({
          launch_id,
          request_key: key ?? null,
          parent: address(from),
          child: to ?? null,
          ...shown,
          pane_id: "",
          location: "",
          message_id: message_id ?? null,
          state: "opening",
          capped: unrestricted ? 0 : 1,
        })
      } catch (error) {
        if (key && /UNIQUE/.test(String(error)))
          throw new Error(
            "This request_id is already launching or launched; repeat the call later to get that launch",
            { cause: error },
          )
        throw error
      }
      // Recorded before the window opens, so the reply can never arrive ahead of it
      if (message_id) store.launchMessage(message_id, address(from), to, input.message, holdUntil)
      const result = await host.spawn(launch, near)
      if (typeof result === "string") throw new Error(result)
      opened = result
    } catch (error) {
      try {
        store.dropLaunch(launch_id)
      } catch {}
      try {
        if (message_id) store.launchStatus(message_id, "failed")
      } catch {}
      if (prepared) await discardCodex(profile.home, prepared.sessionId)
      store.close()
      throw error
    }
    // The window is open now, so a store failure here must not read as nothing having opened
    let unrecorded: string | undefined
    try {
      if (message_id) store.launchStatus(message_id, "delivered")
    } catch {}
    if (!opened.paneId)
      unrecorded = `${host.name === "rex" ? "Rex" : "tmux"} opened a window but didn't say which, so Senu can't check this session or deliver its result, and it may not be held to messaging only you. Do not launch again: check list_agents, and read_thread for its result.`
    else
      try {
        store.launchOpened(launch_id, opened.paneId, opened.location)
      } catch {
        unrecorded =
          "Senu couldn't record where this session opened or close it again, so its result won't be delivered and it may not be held to messaging only you. Ask the user to close it at location."
      }
    // A child Senu can't find again can't be watched or, once it has its address, held to its
    // caller, so it's closed; only one that won't close is left running, with a warning
    if (unrecorded && opened.paneId && (await host.kill(opened.paneId).catch(() => false))) {
      try {
        store.dropLaunch(launch_id)
      } catch {}
      try {
        if (message_id) store.launchStatus(message_id, "failed")
      } catch {}
      store.close()
      if (prepared) await discardCodex(profile.home, prepared.sessionId)
      throw new Error(
        "Senu couldn't record where the session opened, so it closed it again. Nothing is running; try again.",
      )
    }
    store.close()
    return {
      launch_id,
      host,
      profile,
      opened,
      to,
      message_id,
      reached: false,
      ...(unrecorded ? { unrecorded } : {}),
      shown,
    }
  } catch (error) {
    release()
    throw error
  }
}

/** Once the window exists, a failure to check it is a launch that isn't ready, never an error:
 * an error tells the caller nothing opened, and a retry would open a second agent. */
export async function awaitReady(started: Started, waitMs: number, signal?: AbortSignal) {
  if (started.unrecorded) {
    const ready =
      started.restored || !started.opened.paneId
        ? { ready: false }
        : await pollReady(started, waitMs, signal).catch(() => ({ ready: false }))
    return {
      ...ready,
      ...(started.to ? { to: started.to } : {}),
      ...started.shown,
      ...(started.opened.location ? { location: started.opened.location } : {}),
      warning: started.unrecorded,
    }
  }
  if (started.restored && !started.to)
    return {
      ready: false,
      ...(started.exited ? { exited: true } : {}),
      ...started.shown,
      location: started.opened.location,
      reason: started.exited
        ? "The session exited before its address was recorded. Fix the cause before launching again with a new request_id. The saved location may now hold another session."
        : "The session opened, but its address was not recorded before the server restarted. Its saved pane may now hold another session, so it cannot be identified safely. Do not launch again: ask the user to check the saved location.",
    }
  try {
    if (!started.to) {
      const recorded = inStore((s) => s.launchIdentity(started.launch_id))
      if (recorded?.state === "exited") started.exited = true
      if (recorded?.child) {
        started.to = recorded.child
        started.reached = true
      }
    }
    return await pollReady(started, waitMs, signal)
  } catch (e) {
    return {
      ready: false,
      ...(started.message_id ? { message_id: started.message_id } : {}),
      ...(started.to ? { to: started.to } : {}),
      ...started.shown,
      location: started.opened.location,
      reason: `The session opened, but checking on it failed: ${e instanceof Error ? e.message : String(e)}. Do not launch again: call with the same request_id to check again, or check list_agents later.`,
    }
  }
}

// Readiness must agree with both the prepared thread and the pane we opened.
async function pollReady(started: Started, waitMs: number, signal?: AbortSignal) {
  const { host, profile, opened, shown, message_id } = started
  const deadline = Date.now() + waitMs
  for (;;) {
    const live = started.exited ? [] : (await listEntries([profile], false, "live")).entries
    const { to } = started
    const found = live.find(
      (e) =>
        e.thread && e.live && e.live.paneId === opened.paneId && (!to || address(e.thread) === to),
    )
    // Claude records its session before its messaging socket listens
    if (found?.thread && found.live && (await reachable(found.thread))) {
      started.to = address(found.thread)
      started.reached = true
      inStore((s) => s.launchUpdate(started.launch_id, "ready", started.to))
      return {
        ready: true,
        to: started.to,
        ...(message_id ? { message_id } : {}),
        ...shown,
        location: agentLocation(found.live),
      }
    }
    if (started.exited || (await host.exited(opened.paneId))) {
      // This answer reports one that never ran, unless the result watch claimed its report
      // first; a store that can't be read leaves it to this answer
      if (!started.reached && !started.exited)
        started.exited =
          inStore((s) => {
            if (s.launchIdentity(started.launch_id)?.state === "exited") return true
            if (!s.claimLaunch(started.launch_id)) return false
            s.launchResult(started.launch_id, "claimed", "reported")
            s.launchUpdate(started.launch_id, "exited")
            return true
          }) ?? true
      if (started.exited)
        return {
          ready: false,
          ...(started.message_id ? { message_id: started.message_id } : {}),
          exited: true,
          ...shown,
          location: opened.location,
          reason:
            "The session exited before it could take messages; screen shows its last lines. Fix the cause before launching again. The window stays open for the user.",
          screen: await host.screen(opened.paneId),
        }
      return {
        ready: false,
        ...(started.message_id ? { message_id: started.message_id } : {}),
        exited: true,
        ...(started.to ? { to: started.to } : {}),
        ...shown,
        location: opened.location,
        reason: `The session ran and has exited. Its result reaches you as a message${started.message_id ? ", or wait_for_reply with message_id returns it" : ""}. Don't launch again for the same task.`,
      }
    }
    if (started.reached) {
      inStore((s) => s.launchUpdate(started.launch_id, "gone"))
      return {
        ready: false,
        ...(started.message_id ? { message_id: started.message_id } : {}),
        gone: true,
        to,
        ...shown,
        location: opened.location,
        reason:
          "The launched session is no longer running, though its window may hold another session now. Launch again if it's still needed.",
      }
    }
    if (Date.now() >= deadline || signal?.aborted) break
    await setTimeout(1000, undefined, { signal }).catch(() => {})
  }
  return {
    ready: false,
    ...(message_id ? { message_id } : {}),
    ...(started.to ? { to: started.to } : {}),
    ...shown,
    location: opened.location,
    reason:
      "The session opened but is not reachable yet; screen shows its last lines, which may be a login or first-run prompt. Do not launch again: call with the same request_id to keep waiting, check list_agents later, or ask the user to look at location.",
    screen: await host.screen(opened.paneId),
  }
}
