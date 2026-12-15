import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"

import {
  antigravityBrainDir,
  antigravityConvDir,
  antigravityGeminiDir,
  antigravityLogDir,
  isValidAntigravitySessionId,
} from "~/antigravity.ts"
import type { Profile } from "~/config.ts"
import { agentFromProcess, processArgv, run, type Pane } from "~/detect/panes.ts"
import { launchedPanes } from "~/mcp/store.ts"
import { canonical } from "~/paths.ts"
import { profileKey } from "~/usage/cache.ts"

import { codexThreadIdentities, type CodexThreadIdentity } from "./codex.ts"
import { threadKey } from "./thread.ts"

// Claude writes sessions/<pid>.json naming its session and leaves it behind if it crashes, so a
// reused pid can claim it. Codex holds thread-writer-locks/<id>.lock open while a thread runs; a
// crash can leave the file behind, never the open descriptor.

/** The threads each process holds, by `threadKey` */
type SessionsByPid = Map<number, string[]>

function hold(holders: SessionsByPid, pid: number, key: string) {
  holders.set(pid, [...(holders.get(pid) ?? []), key])
}

function claudeSessionsByPid(p: Profile, holders: SessionsByPid) {
  const dir = join(p.home, "sessions")
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    try {
      const { pid, sessionId } = JSON.parse(readFileSync(join(dir, name), "utf8"))
      if (Number.isInteger(pid) && typeof sessionId === "string")
        hold(holders, pid, threadKey(profileKey(p), sessionId))
    } catch {}
  }
}

// lsof -F prints a `p<pid>` line, then an `n<path>` line per open file. `profileOf` names the
// profile whose lock directory a lock is in.
export function parseLsof(
  out: string,
  profileOf: (lockDir: string) => string | undefined,
  holders: SessionsByPid = new Map(),
): SessionsByPid {
  let pid = 0
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1))
    else if (line.startsWith("n") && line.endsWith(".lock") && pid) {
      const lock = line.slice(1)
      const profile = profileOf(dirname(lock))
      if (profile) hold(holders, pid, threadKey(profile, basename(lock, ".lock")))
    }
  }
  return holders
}

const AGY_DB = /^(.+?)\.db(?:-shm|-wal)?$/
const AGY_LOG = /^cli-\d+_\d+\.log$/
const AGY_LOG_TAIL_BYTES = 128 << 10
const AGY_LOG_MSG = /(?:Sending|Forwarding) user message to conversation ([0-9a-f-]{36})/g
const AGY_LOG_CASCADE = /\bcascade_id:([0-9a-f-]{36})/g

function lastMatch(text: string, re: RegExp): string | null {
  let found: string | null = null
  for (const m of text.matchAll(re)) found = m[1]!
  return found
}

/** Reads the last `AGY_LOG_TAIL_BYTES` of an `agy` CLI log for its latest conversation ID. */
export function lastAntigravityLogSession(path: string): string | null {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return null
  }
  try {
    const size = fstatSync(fd).size
    const len = Math.min(size, AGY_LOG_TAIL_BYTES)
    if (len <= 0) return null
    const buf = Buffer.alloc(len)
    const n = readSync(fd, buf, 0, len, size - len)
    const text = buf.subarray(0, n).toString("utf8")
    return lastMatch(text, AGY_LOG_MSG) ?? lastMatch(text, AGY_LOG_CASCADE)
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/** Parses `lsof -Fpn` output for `agy` processes holding `conversations/<id>.db*` or `log/cli-*.log` open. */
export function parseAntigravityLsof(
  out: string,
  profileOf: (convDir: string) => string | undefined,
  holders: SessionsByPid = new Map(),
  profileOfLog?: (logDir: string) => string | undefined,
  readLogSession: (path: string) => string | null = lastAntigravityLogSession,
): SessionsByPid {
  let pid = 0
  const seen = new Set<string>()
  const logs = new Map<number, { profile: string; path: string }>()
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1))
    else if (line.startsWith("n") && pid) {
      const path = line.slice(1)
      const dir = dirname(path)
      const name = basename(path)
      const profile = profileOf(dir)
      if (profile) {
        const match = AGY_DB.exec(name)
        if (match) {
          const key = threadKey(profile, match[1]!)
          const dedupe = `${pid}\0${key}`
          if (!seen.has(dedupe)) {
            seen.add(dedupe)
            hold(holders, pid, key)
          }
        }
        continue
      }
      if (profileOfLog && !logs.has(pid) && AGY_LOG.test(name)) {
        const logProfile = profileOfLog(dir)
        if (logProfile) logs.set(pid, { profile: logProfile, path })
      }
    }
  }
  // agy closes its SQLite .db* files when idle, so fall back to its always-open cli-*.log.
  for (const [logPid, { profile, path }] of logs) {
    if (holders.has(logPid)) continue
    const sessionId = readLogSession(path)
    if (sessionId) hold(holders, logPid, threadKey(profile, sessionId))
  }
  return holders
}

const LSOF = Bun.which("lsof") ?? (existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof")

export function agyArgvSession(argv: string[]): string | null {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!
    const eq = /^--(?:conversation|resume)=(.+)$/.exec(a)
    const candidate = eq
      ? eq[1]!
      : (a === "--conversation" || a === "--resume" || a === "-r") && argv[i + 1]
        ? argv[i + 1]!
        : null
    if (candidate) return isValidAntigravitySessionId(candidate) ? candidate : null
  }
  return null
}

export function agyArgvGeminiDir(argv: string[]): string | null {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!
    const eq = /^--gemini_dir=(.+)$/.exec(a)
    if (eq) return eq[1]!
    if (a === "--gemini_dir" && argv[i + 1]) return argv[i + 1]!
  }
  return null
}

const lockDir = (home: string) => join(home, "thread-writer-locks")

function codexLocks(home: string): string[] {
  const dir = lockDir(home)
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith(".lock") && !n.startsWith("."))
      .map((n) => join(dir, n))
  } catch {
    return []
  }
}

export interface Proc {
  ppid: number
  command: string
}

export function parseProcs(out: string): Map<number, Proc> {
  const procs = new Map<number, Proc>()
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line)
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), command: m[3]! })
  }
  return procs
}

export function stillClaude(
  claude: SessionsByPid,
  procs: Map<number, Proc>,
  argv: (pid: number) => string[] = processArgv,
): SessionsByPid {
  return new Map(
    [...claude].filter(([pid]) => {
      const proc = procs.get(pid)
      return proc && agentFromProcess(proc.command, () => argv(pid)) === "claude"
    }),
  )
}

export function panesFor(
  holders: SessionsByPid,
  procs: Map<number, Proc>,
  panes: Pick<Pane, "id" | "pid">[],
): Map<string, string> {
  const byShell = new Map(panes.map((p) => [p.pid, p.id]))
  const live = new Map<string, string>()
  for (const [pid, sessions] of holders) {
    let at: number | undefined = pid
    while (at !== undefined && at > 1 && !byShell.has(at)) at = procs.get(at)?.ppid
    const pane = at === undefined ? undefined : byShell.get(at)
    if (pane) for (const s of sessions) live.set(s, pane)
  }
  return live
}

export interface Holder {
  pid: number
  command: string
}

export interface Running {
  /** Running threads' panes, by `threadKey` */
  paneByThread: Map<string, string>
  /** The processes holding threads outside every pane, by `threadKey` */
  offPane: Map<string, Holder>
  /** The panes a daemon-hosted Codex thread's title matches when several do, by `threadKey` */
  sharedTitle: Map<string, string[]>
}

/** The holders `panesFor` could not place, leaving out processes that exited. */
export function offPanes(
  holders: SessionsByPid,
  procs: Map<number, Proc>,
  paneByThread: Map<string, string>,
): Map<string, Holder> {
  const off = new Map<string, Holder>()
  for (const [pid, keys] of holders) {
    const proc = procs.get(pid)
    if (!proc) continue
    for (const key of keys)
      if (!paneByThread.has(key)) off.set(key, { pid, command: basename(proc.command) })
  }
  return off
}

/** App servers can own many threads, even while still parented by the first TUI. */
export function codexServers(
  pids: number[],
  argv: (pid: number) => string[] = processArgv,
): Set<number> {
  return new Set(pids.filter((pid) => argv(pid).includes("app-server")))
}

/** Whether a Codex app server, like the shared daemon, started this process. Its environment is
 * then the server's, from wherever that started, not the calling thread's terminal's. */
export const underCodexServer = (
  ppid = process.ppid,
  argv: (pid: number) => string[] = processArgv,
) => {
  const [command = "", ...args] = argv(ppid)
  return basename(command) === "codex" && args.includes("app-server")
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

// Mirror Codex's status_surfaces.rs + terminal_title.rs: trim, truncate by
// grapheme, then sanitize the assembled title. Order matters at the boundary.
const titleWhitespace = /\p{White_Space}/u
const disallowedTitleChar =
  // oxlint-disable-next-line eslint/no-misleading-character-class -- intentionally strip Codex's exact combining/invisible codepoint ranges
  /[\p{Cc}\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\ufff9-\ufffb\u{1bca0}-\u{1bca3}\u{e0100}-\u{e01ef}]/u
const activityPrefixes = [
  "",
  "● ",
  ...["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"].flatMap((s) => [`${s} `, `● ${s} `]),
]

function sanitizeTitle(title: string): string {
  let out = ""
  let count = 0
  let space = false
  for (const ch of title) {
    if (titleWhitespace.test(ch)) {
      space = out.length > 0
      continue
    }
    if (disallowedTitleChar.test(ch)) continue
    if (space && 240 - count > 1) {
      out += " "
      count++
      space = false
    }
    if (count >= 240) break
    out += ch
    count++
  }
  return out
}

function terminalThreadTitles(title: string): string[] {
  const trimmed = title.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")
  if (!trimmed) return []
  const chars = [...graphemes.segment(trimmed)].map((g) => g.segment)
  const name = chars.length > 48 ? chars.slice(0, 45).join("") + "..." : trimmed
  // Keep the separator during sanitization so trailing whitespace/invisibles
  // behave as they do in the complete `<activity><name> | <project>` title.
  return activityPrefixes.map((prefix) => sanitizeTitle(`${prefix}${name} |`))
}

type TitledPane = Pick<Pane, "id" | "oscTitle" | "cwd" | "session">

/** The open threads each pane's title and cwd could belong to. An approval notice keeps the
 * thread's name behind it and is matched on that; a bare notice names nothing. */
function titleMatches(threads: CodexThreadIdentity[], panes: TitledPane[]) {
  const identities = threads.map((t) => ({
    key: t.key,
    cwd: t.cwd,
    titles: new Set(t.titles.flatMap(terminalThreadTitles)),
  }))
  return panes.map((pane) => {
    const notice = /^(?:● )?(?:\[ [!.] \] )?Action Required(?: \| (.*))?$/i.exec(pane.oscTitle)
    const shown = notice ? notice[1] : pane.oscTitle
    const named = (text: string) =>
      identities.filter(
        // Codex hides its cwd, and one exec'd straight into its tab has no shell to stand in
        (t) =>
          (!pane.cwd || t.cwd === pane.cwd) &&
          [...t.titles].some((title) => text.startsWith(title + " ")),
      )
    // A thread can be named like the notice itself, and then the title reads both ways
    const unclear = !!notice && named(pane.oscTitle).length > 0
    return { pane: pane.id, threads: shown && !unclear ? named(shown) : [] }
  })
}

/** The free panes each unplaced thread's title matches, for threads several panes match. */
export function sharedCodexTitles(
  placed: ReadonlyMap<string, string>,
  threads: CodexThreadIdentity[],
  panes: TitledPane[],
): Map<string, string[]> {
  const occupied = new Set(placed.values())
  const shared = new Map<string, string[]>()
  for (const { pane, threads: matches } of titleMatches(threads, panes))
    for (const { key } of matches)
      if (!placed.has(key) && !occupied.has(pane))
        shared.set(key, [...(shared.get(key) ?? []), pane])
  return new Map([...shared].filter(([, ids]) => ids.length > 1))
}

/** Only accept a title/cwd match unique across both open threads and client panes. `launched`
 * names the pane Senu opened each of its own threads in; there the title only has to still
 * agree, since a TUI that moved on with /new shows another, so threads that share a title stay
 * reachable. A bare approval notice leaves its pane unplaced. */
export function addCodexTitles(
  live: Map<string, string>,
  threads: CodexThreadIdentity[],
  panes: TitledPane[],
  launched: ReadonlyMap<string, string> = new Map(),
): Map<string, string> {
  const all = titleMatches(threads, panes)
  const matched = new Map(live)
  const occupied = new Set(live.values())
  for (const [key, pane] of launched) {
    const at = all.find((c) => c.pane === pane)
    if (!at || matched.has(key) || occupied.has(pane)) continue
    if (at.threads.some((t) => t.key === key)) {
      matched.set(key, pane)
      occupied.add(pane)
    }
  }
  const candidates = all
    .filter((c) => !occupied.has(c.pane))
    .map((c) => ({ pane: c.pane, threads: c.threads.filter((t) => !matched.has(t.key)) }))
  for (const { pane, threads: matches } of candidates) {
    const thread = matches.length === 1 ? matches[0] : undefined
    if (!thread || matched.has(thread.key) || occupied.has(pane)) continue
    if (candidates.filter((c) => c.threads.some((t) => t.key === thread.key)).length === 1) {
      matched.set(thread.key, pane)
      occupied.add(pane)
    }
  }
  return matched
}

export async function runningThreads(
  profiles: Profile[],
  panes: (Pick<Pane, "id" | "pid"> &
    Partial<Pick<Pane, "oscTitle" | "cwd" | "session" | "dead">>)[],
): Promise<Running> {
  const claude: SessionsByPid = new Map()
  for (const p of profiles) if (p.kind === "claude") claudeSessionsByPid(p, claude)
  const codex = profiles.filter((p) => p.kind === "codex")
  const locks = codex.flatMap((p) => codexLocks(p.home))
  // lsof names files by their real path
  const real = (dir: string) => {
    try {
      return realpathSync(dir)
    } catch {
      return dir
    }
  }
  const profileByDir = new Map(codex.map((p) => [real(lockDir(p.home)), profileKey(p)]))
  const agy = profiles.filter((p) => p.kind === "antigravity")
  const agyProfileByDir = new Map(agy.map((p) => [real(antigravityConvDir(p.home)), profileKey(p)]))
  const agyProfileByLogDir = new Map(
    agy.map((p) => [real(antigravityLogDir(p.home)), profileKey(p)]),
  )
  const procs = parseProcs((await run(["ps", "-axo", "pid=,ppid=,comm="])).out)
  // lsof checks every process's files unless given pids, which takes it ~400 ms
  const pids = locks.length ? codexPids(procs) : []
  const agyRunning = agy.length ? antigravityPids(procs) : []
  const [lsof, agyLsof] = await Promise.all([
    pids.length
      ? run([LSOF, "-nP", "-a", "-p", pids.join(","), "-Fpn", "--", ...locks])
      : Promise.resolve({ out: "" }),
    agyRunning.length
      ? run([LSOF, "-nP", "-a", "-p", agyRunning.join(","), "-Fpn"])
      : Promise.resolve({ out: "" }),
  ])
  const holders = parseAntigravityLsof(
    agyLsof.out,
    (dir) => agyProfileByDir.get(dir),
    parseLsof(lsof.out, (dir) => profileByDir.get(dir), stillClaude(claude, procs)),
    (dir) => agyProfileByLogDir.get(dir),
  )
  for (const pid of agyRunning) {
    if (holders.has(pid)) continue
    const argv = processArgv(pid)
    const sessionId = agyArgvSession(argv)
    if (!sessionId) continue
    const geminiDir = agyArgvGeminiDir(argv)
    const candidates = geminiDir
      ? agy.filter((p) => canonical(antigravityGeminiDir(p.home)) === canonical(geminiDir))
      : agy
    const owner = candidates.find((p) => existsSync(join(antigravityBrainDir(p.home), sessionId)))
    if (owner) hold(holders, pid, threadKey(profileKey(owner), sessionId))
  }
  const servers = codexServers(pids)
  const direct = new Map([...holders].filter(([pid]) => !servers.has(pid)))
  const live = panesFor(direct, procs, panes)
  const clients = panesFor(
    new Map(pids.filter((pid) => !servers.has(pid)).map((pid) => [pid, [String(pid)]])),
    procs,
    panes,
  )
  const clientPanes = new Set(clients.values())
  const titled = panes.flatMap((p) =>
    clientPanes.has(p.id) &&
    !p.dead &&
    p.oscTitle !== undefined &&
    p.cwd !== undefined &&
    p.session !== undefined
      ? [{ id: p.id, oscTitle: p.oscTitle, cwd: p.cwd, session: p.session }]
      : [],
  )
  const open = new Set([...holders.values()].flat())
  const identities =
    servers.size && titled.length
      ? codex.flatMap((p) => {
          try {
            return codexThreadIdentities(p, open)
          } catch {
            // listThreads reports unreadable profiles; retain the other process matches.
            return []
          }
        })
      : []
  const paneByThread = addCodexTitles(
    live,
    identities,
    titled,
    identities.length ? launchedPanes() : undefined,
  )
  return {
    paneByThread,
    offPane: offPanes(holders, procs, paneByThread),
    sharedTitle: sharedCodexTitles(paneByThread, identities, titled),
  }
}

export function codexPids(
  procs: Map<number, Proc>,
  argv: (pid: number) => string[] = processArgv,
): number[] {
  return [...procs]
    .filter(([pid, p]) => agentFromProcess(p.command, () => argv(pid)) === "codex")
    .map(([pid]) => pid)
}

export function antigravityPids(
  procs: Map<number, Proc>,
  argv: (pid: number) => string[] = processArgv,
): number[] {
  return [...procs]
    .filter(([pid, p]) => agentFromProcess(p.command, () => argv(pid)) === "antigravity")
    .map(([pid]) => pid)
}

/** MCP children do not receive CODEX_THREAD_ID. Only use locks owned by their direct
 * parent, and let the caller reject ambiguous parents such as a shared daemon. */
export async function parentCodexThreads(
  profiles: Profile[],
  pid = process.ppid,
): Promise<Set<string>> {
  const codex = profiles.filter((p) => p.kind === "codex")
  const locks = codex.flatMap((p) => codexLocks(p.home))
  if (!locks.length) return new Set()
  const profileByDir = new Map(
    codex
      .filter((p) => codexLocks(p.home).length)
      .map((p) => [realpathSync(lockDir(p.home)), profileKey(p)]),
  )
  const result = await run(["lsof", "-nP", "-a", "-p", String(pid), "-Fpn", "--", ...locks])
  const holders = parseLsof(result.out, (dir) => profileByDir.get(dir))
  return new Set(holders.get(pid) ?? [])
}
