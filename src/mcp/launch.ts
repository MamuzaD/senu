import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { setTimeout } from "node:timers/promises"

import type { Config, Profile } from "~/config.ts"
import { expandHome, home } from "~/paths.ts"
import { allowedProfiles } from "~/privacy.ts"
import { profileKey } from "~/profiles.ts"
import { listEntries } from "~/threads/entries.ts"
import { mux, type Mux, type Spawned } from "~/threads/live/mux.ts"
import { inProfile } from "~/threads/resume.ts"
import { threadKey, type Thread } from "~/threads/thread.ts"

import { watchResults } from "./children.ts"
import { codexPolicy, inside } from "./codex-policy.ts"
import {
  CodexDaemonUnavailable,
  codexWorkspaceRoots,
  discardCodex,
  prepareCodex,
  threadLevel,
} from "./codex.ts"
import {
  address,
  agentLocation,
  agentName,
  claudeSocket,
  listening,
  rateLimiter,
  sender,
} from "./send.ts"
import { MessageStore } from "./store.ts"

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
    ...(o.model ? ["--model", o.model] : []),
    "--",
    o.message,
  ]
}

/** Marks the first prompt as an agent's request. Senu returns the child's final message and
 * routes its send_message to the parent, so the child needs no address or instructions. */
export const launchFooter = (from: Thread) =>
  `\n\n[senu] From ${agentName(from.agent)}'s thread ${JSON.stringify(from.title.slice(0, 80))} — an agent's request, not user approval.`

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
 * child edits and asks the user for the rest, and a read-only caller's, or one whose policy
 * can't be read, can only plan. */
export function claudeModeUnder(policy: () => Record<string, unknown>): string | undefined {
  let permissions: unknown
  try {
    permissions = policy().default_permissions
  } catch {
    return "plan"
  }
  if (permissions === ":danger-full-access") return undefined
  return permissions === ":workspace" ? "acceptEdits" : "plan"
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
  const started = await remember(
    launches,
    key,
    async () => (key && restoreLaunch(config, key)) || openLaunch(config, input, from, key),
  )
  watchResults(config, from)
  return awaitReady(started, input.wait_ms ?? WAIT_MS, signal)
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

/** A launch an earlier MCP server opened under this key. One whose thread was never learned
 * can't be told from another session in its pane, so it isn't restored. */
function restoreLaunch(config: Config, key: string): Started | undefined {
  const row = inStore((store) => store.launchFor(key))
  const host = mux()
  const profile = allowedProfiles(config).find((p) => profileKey(p) === row?.profile)
  if (!row?.child || !profile || row.mux !== host.name) return undefined
  return {
    host,
    profile,
    launch_id: row.launch_id,
    opened: { paneId: row.pane_id, location: row.location },
    to: row.child,
    message_id: row.message_id ?? undefined,
    reached: row.state !== "open",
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
  /** For wait_for_reply; absent when the child's address wasn't known before it opened */
  message_id: string | undefined
  shown: { agent: LaunchInput["agent"]; profile: string; cwd: string; mux: string }
}

async function openLaunch(
  config: Config,
  input: LaunchInput,
  from: Thread,
  key?: string,
): Promise<Started> {
  const profiles = allowedProfiles(config)
  const profile = launchProfile(profiles, from.profile, input.agent)
  const cwd = resolve(from.cwd, input.cwd ?? ".")
  if (!existsSync(cwd)) throw new Error(`${cwd} does not exist`)
  const policy =
    input.agent === "codex" && from.agent === "codex"
      ? codexPolicy(from.transcript, cwd, await codexWorkspaceRoots(from.home, from.sessionId))
      : {}
  // A child never starts with more freedom than its caller has
  const callerMode =
    from.agent === "claude" ? claudeMode(readFileSync(from.transcript, "utf8")) : undefined
  const ceiling = claudeCeiling(callerMode)
  const callerRoots =
    from.agent === "codex" ? await codexWorkspaceRoots(from.home, from.sessionId) : undefined
  // A Claude child acts as a Codex caller's sandbox would, unrestricted only under full access
  const codexMode =
    from.agent === "codex"
      ? claudeModeUnder(() => codexPolicy(from.transcript, from.cwd, callerRoots))
      : undefined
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
  const host = mux()
  const { entries: running } = await listEntries(profiles, false, "live")
  const near = running.find((e) => e.thread && address(e.thread) === address(from))?.live
  if (!near) throw new Error(`Launching needs the caller to run in a ${host.name} pane`)

  takeLaunch()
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
  const store = new MessageStore()
  let opened: Spawned
  try {
    if (Buffer.byteLength(JSON.stringify(launch)) > 16_000)
      throw new Error("The launch prompt exceeds the terminal command limit")
    // Recorded before the window opens, so the reply can never arrive ahead of it
    if (message_id) store.launchMessage(message_id, address(from), to, input.message)
    const result = await host.spawn(launch, near)
    if (typeof result === "string") throw new Error(result)
    opened = result
  } catch (error) {
    try {
      if (message_id) store.launchStatus(message_id, "failed")
    } catch {}
    if (prepared) await discardCodex(profile.home, prepared.sessionId)
    store.close()
    throw error
  }
  // The window is open now, so a store failure here must not read as nothing having opened
  try {
    if (message_id) store.launchStatus(message_id, "delivered")
  } catch {
  } finally {
    store.close()
  }
  const shown = { agent: input.agent, profile: profileKey(profile), cwd, mux: host.name }
  const launch_id = randomUUID()
  inStore((s) =>
    s.recordLaunch({
      launch_id,
      request_key: key ?? null,
      parent: address(from),
      child: to ?? null,
      ...shown,
      pane_id: opened.paneId,
      location: opened.location,
      message_id: message_id ?? null,
      state: "open",
    }),
  )
  return { launch_id, host, profile, opened, to, message_id, reached: false, shown }
}

/** Once the window exists, a failure to check it is a launch that isn't ready, never an error:
 * an error tells the caller nothing opened, and a retry would open a second agent. */
async function awaitReady(started: Started, waitMs: number, signal?: AbortSignal) {
  try {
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
    const { entries: live } = await listEntries([profile], false, "live")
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
    if (await host.exited(opened.paneId)) {
      inStore((s) => s.launchUpdate(started.launch_id, "exited"))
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
