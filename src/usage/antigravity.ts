import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { antigravityEnv, antigravityLaunch } from "~/antigravity.ts"
import { home } from "~/paths.ts"

import { errorSnapshot, nowSeconds, type Limit, type Snapshot } from "./types.ts"

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const TIMEOUT_MS = 15_000
const POLL_MS = 150

interface QuotaBucket {
  remaining_fraction?: unknown
  reset_time?: unknown
  reset_in_seconds?: unknown
}

interface StatusLinePayload {
  plan_tier?: unknown
  email?: unknown
  quota?: Record<string, QuotaBucket>
}

const KNOWN_KEYS: Record<string, { label: string; windowMs: number; order: number }> = {
  "gemini-5h": { label: "Session", windowMs: 5 * HOUR_MS, order: 0 },
  "gemini-weekly": { label: "Week", windowMs: 7 * DAY_MS, order: 1 },
  "3p-5h": { label: "3P 5h", windowMs: 5 * HOUR_MS, order: 2 },
  "3p-weekly": { label: "3P week", windowMs: 7 * DAY_MS, order: 3 },
}

function describeBucket(key: string): { label: string; windowMs: number | null; order: number } {
  const known = KNOWN_KEYS[key]
  if (known) return known
  const m = /^(.+?)-(5h|weekly)$/.exec(key)
  if (m) {
    const group = m[1]!.slice(0, 4)
    const suffix = m[2] === "5h" ? "5h" : "wk"
    return {
      label: `${group[0]!.toUpperCase()}${group.slice(1)} ${suffix}`,
      windowMs: m[2] === "5h" ? 5 * HOUR_MS : 7 * DAY_MS,
      order: m[2] === "5h" ? 10 : 11,
    }
  }
  return { label: key.slice(0, 8), windowMs: null, order: 20 }
}

function parseResetsAt(bucket: QuotaBucket, now: number): number | null {
  if (typeof bucket.reset_time === "string" && bucket.reset_time) {
    const ms = Date.parse(bucket.reset_time)
    if (!Number.isNaN(ms) && ms > 0) return Math.floor(ms / 1000)
  }
  if (
    typeof bucket.reset_in_seconds === "number" &&
    Number.isFinite(bucket.reset_in_seconds) &&
    bucket.reset_in_seconds > 0
  )
    return now + Math.round(bucket.reset_in_seconds)
  return null
}

function clampPercent(fraction: number): number {
  return Math.max(0, Math.min(100, fraction * 100))
}

/** Parses the JSON payload `agy` pipes to a `statusLine` command into a senu Snapshot. */
export function parseAntigravityStatusLine(data: unknown, now = nowSeconds()): Snapshot {
  if (!data || typeof data !== "object") return errorSnapshot("Invalid Antigravity status payload")
  const payload = data as StatusLinePayload
  const quota = payload.quota
  if (!quota || typeof quota !== "object")
    return errorSnapshot("Antigravity status payload has no quota")

  const entries = Object.entries(quota)
    .filter(([, b]) => b && typeof b === "object")
    .map(([key, bucket]) => {
      const meta = describeBucket(key)
      const fraction =
        typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
          ? bucket.remaining_fraction
          : null
      const limit: Limit = {
        label: meta.label,
        left: fraction == null ? null : clampPercent(fraction),
        resetsAt: parseResetsAt(bucket, now),
        windowMs: meta.windowMs,
      }
      return { key, order: meta.order, limit }
    })
    .toSorted((a, b) => a.order - b.order || a.key.localeCompare(b.key))

  if (!entries.length) return errorSnapshot("Antigravity status payload has no quota")

  return {
    ok: true,
    error: null,
    updatedAt: now,
    planType: typeof payload.plan_tier === "string" && payload.plan_tier ? payload.plan_tier : null,
    limits: entries.map((e) => e.limit),
    spend: null,
    banked: null,
  }
}

const shellQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`

function tryReadPayload(path: string): StatusLinePayload | null {
  if (!existsSync(path)) return null
  try {
    const raw = readFileSync(path, "utf8").trim()
    if (!raw) return null
    const parsed = JSON.parse(raw) as StatusLinePayload
    if (
      parsed?.quota &&
      typeof parsed.quota === "object" &&
      !Array.isArray(parsed.quota) &&
      Object.keys(parsed.quota).length > 0
    )
      return parsed
  } catch {}
  return null
}

/**
 * Fetches Antigravity quota on demand by starting the unmodified `agy` binary in a PTY with
 * a one-session `statusLine` command, then exiting as soon as the quota JSON lands.
 */
export async function fetchAntigravity(
  profileHome?: string,
  binary = Bun.which("agy"),
  timeoutMs = TIMEOUT_MS,
): Promise<Snapshot> {
  if (!binary) return errorSnapshot("agy is not installed")
  if (profileHome && !existsSync(profileHome)) return errorSnapshot("No Antigravity profile folder")

  const dir = mkdtempSync(join(tmpdir(), "senu-agy-"))
  const outPath = join(dir, "status.json")
  const tmpPath = `${outPath}.part`
  const settings = JSON.stringify({
    statusLine: {
      type: "command",
      command: `cat > ${shellQuote(tmpPath)} && mv ${shellQuote(tmpPath)} ${shellQuote(outPath)}`,
      enabled: true,
    },
  })

  let proc: ReturnType<typeof Bun.spawn> | undefined
  let exited = false
  let exitPromise: Promise<number> | undefined
  // The PTY makes agy a session leader, so its pid is also its process group: signal the
  // group, so helpers it started go too, even after agy itself has exited.
  const signal = (sig: NodeJS.Signals) => {
    if (!proc) return
    try {
      process.kill(-proc.pid, sig)
    } catch {
      try {
        if (!exited) proc.kill(sig)
      } catch {}
    }
  }
  const removeDir = () => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
  // process.exit, as the popup quits with, skips the finally below.
  const abandon = () => {
    signal("SIGKILL")
    removeDir()
  }
  process.once("exit", abandon)
  try {
    const launch = antigravityLaunch(profileHome ?? join(home, ".gemini"))
    proc = Bun.spawn([binary, ...launch.args, "--settings", settings], {
      cwd: dir,
      env: antigravityEnv(launch),
      terminal: {
        cols: 80,
        rows: 24,
        data() {},
      },
    })

    exitPromise = proc.exited.then((code) => {
      exited = true
      return code
    })

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const payload = tryReadPayload(outPath)
      if (payload) return parseAntigravityStatusLine(payload)
      if (exited) break
      await Promise.race([Bun.sleep(POLL_MS), exitPromise])
    }

    const payload = tryReadPayload(outPath)
    if (payload) return parseAntigravityStatusLine(payload)
    return errorSnapshot(
      exited ? "agy exited before reporting quota" : "Timed out reading agy quota",
    )
  } catch (err) {
    return errorSnapshot(err instanceof Error ? err.message : String(err))
  } finally {
    signal("SIGTERM")
    try {
      proc?.terminal?.close()
    } catch {}
    if (exitPromise && !exited) await Promise.race([exitPromise, Bun.sleep(500)])
    if (proc) {
      signal("SIGKILL")
      if (exitPromise && !exited) await Promise.race([exitPromise, Bun.sleep(200)])
    }
    removeDir()
    process.off("exit", abandon)
  }
}
