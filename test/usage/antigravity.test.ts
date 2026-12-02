import { describe, expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { fetchAntigravity, parseAntigravityStatusLine } from "~/usage/antigravity.ts"

/** A stand-in `agy` that feeds its statusLine command a quota, records each start in `starts`,
 * leaves a helper running whose pid lands in `helper.pid`, then idles until killed. */
function writeFakeAgy(dir: string, delay = 0): string {
  const fakeAgy = join(dir, "agy")
  writeFileSync(
    fakeAgy,
    [
      "#!/bin/sh",
      `echo $$ >> '${dir}/starts'`,
      // Ignores the PTY's hangup, like a daemonized helper would.
      `sh -c 'trap "" HUP; exec sleep 30' & echo $! > '${dir}/helper.pid'`,
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--settings" ]; then settings="$2"; break; fi',
      "  shift",
      "done",
      `sleep ${delay}`,
      `cmd=$(${process.execPath} -e 'console.log(JSON.parse(process.argv[1]).statusLine.command)' "$settings")`,
      `printf '%s' '{"plan_tier":"Pro","quota":{"gemini-5h":{"remaining_fraction":0.8,"reset_in_seconds":3600},"gemini-weekly":{"remaining_fraction":0.6,"reset_in_seconds":86400}}}' | sh -c "$cmd"`,
      "exec sleep 5",
      "",
    ].join("\n"),
  )
  chmodSync(fakeAgy, 0o755)
  return fakeAgy
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

describe("parseAntigravityStatusLine", () => {
  test("parses Gemini and 3P quota buckets, plan tier, and epoch-zero resets", () => {
    const snap = parseAntigravityStatusLine(
      {
        plan_tier: "Google AI Pro",
        email: "user@example.com",
        quota: {
          "3p-5h": {
            remaining_fraction: 1,
            reset_time: "1970-01-01T00:00:00Z",
            reset_in_seconds: 0,
          },
          "3p-weekly": {
            remaining_fraction: 1,
            reset_time: "1970-01-01T00:00:00Z",
            reset_in_seconds: 0,
          },
          "gemini-5h": {
            remaining_fraction: 0.9517374,
            reset_time: "2026-12-02T09:57:51Z",
            reset_in_seconds: 17168,
          },
          "gemini-weekly": {
            remaining_fraction: 0.98793435,
            reset_time: "2026-12-09T04:57:51Z",
            reset_in_seconds: 603968,
          },
        },
      },
      1_796_200_000,
    )

    expect(snap.ok).toBe(true)
    expect(snap.planType).toBe("Google AI Pro")
    expect(snap.limits).toHaveLength(4)
    expect(snap.limits[0]).toEqual({
      label: "Session",
      left: 95.17374,
      resetsAt: Math.floor(Date.parse("2026-12-02T09:57:51Z") / 1000),
      windowMs: 5 * HOUR_MS,
    })
    expect(snap.limits[1]).toEqual({
      label: "Week",
      left: 98.793435,
      resetsAt: Math.floor(Date.parse("2026-12-09T04:57:51Z") / 1000),
      windowMs: 7 * DAY_MS,
    })
    expect(snap.limits[2]).toEqual({
      label: "3P 5h",
      left: 100,
      resetsAt: null,
      windowMs: 5 * HOUR_MS,
    })
    expect(snap.limits[3]).toEqual({
      label: "3P week",
      left: 100,
      resetsAt: null,
      windowMs: 7 * DAY_MS,
    })
  })

  test("falls back to reset_in_seconds when reset_time is missing", () => {
    const snap = parseAntigravityStatusLine(
      {
        quota: {
          "gemini-5h": { remaining_fraction: 0.5, reset_in_seconds: 3600 },
        },
      },
      1000,
    )
    expect(snap.ok).toBe(true)
    expect(snap.limits[0]?.resetsAt).toBe(4600)
  })

  test("returns an error snapshot when quota is missing or empty", () => {
    expect(parseAntigravityStatusLine({}).ok).toBe(false)
    expect(parseAntigravityStatusLine({ quota: {} }).ok).toBe(false)
    expect(parseAntigravityStatusLine(null).ok).toBe(false)
  })
})

describe("fetchAntigravity", () => {
  test("returns an error snapshot when agy is not installed", async () => {
    const snap = await fetchAntigravity(undefined, null)
    expect(snap.ok).toBe(false)
    expect(snap.error).toBe("agy is not installed")
  })

  test("returns an error snapshot when a configured profile folder does not exist", async () => {
    const snap = await fetchAntigravity("/nonexistent/senu-agy-profile", "/usr/bin/true")
    expect(snap.ok).toBe(false)
    expect(snap.error).toBe("No Antigravity profile folder")
  })

  test("spawns agy in a PTY, executes statusLine command, and parses quota", async () => {
    const dir = mkdtempSync(join(tmpdir(), "senu-fake-agy-"))
    const fakeAgy = writeFakeAgy(dir)
    try {
      const snap = await fetchAntigravity(dir, fakeAgy, 5_000)
      expect(snap.ok).toBe(true)
      expect(snap.planType).toBe("Pro")
      expect(snap.limits.map((l) => [l.label, l.left])).toEqual([
        ["Session", 80],
        ["Week", 60],
      ])
      // Helpers agy started die with it.
      const helper = Number(readFileSync(join(dir, "helper.pid"), "utf8"))
      await Bun.sleep(100)
      expect(alive(helper)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

test("concurrent expired Antigravity snapshots start agy once", () => {
  const dir = mkdtempSync(join(tmpdir(), "senu-agy-lock-"))
  const bin = join(dir, "bin")
  mkdirSync(bin)
  writeFakeAgy(bin, 1)
  const profile = join(dir, ".gemini", "antigravity-cli")
  mkdirSync(profile, { recursive: true })
  const script = `
    import { getSnapshot } from "~/usage/cache.ts"
    const p = { kind: "antigravity", name: "t", home: process.env.FIXTURE_HOME }
    const snaps = await Promise.all([getSnapshot(p), getSnapshot(p)])
    console.log(JSON.stringify(snaps.map((s) => s.ok)))
  `
  try {
    const run = Bun.spawnSync([process.execPath, "-e", script], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        XDG_CACHE_HOME: join(dir, "cache"),
        FIXTURE_HOME: profile,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(run.stderr.toString()).toBe("")
    expect(JSON.parse(run.stdout.toString())).toEqual([true, true])
    expect(readFileSync(join(bin, "starts"), "utf8").trim().split("\n")).toHaveLength(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("exiting mid-fetch kills agy's helpers and removes the temp folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "senu-agy-exit-"))
  const bin = join(dir, "bin")
  const tmp = join(dir, "tmp")
  mkdirSync(bin)
  mkdirSync(tmp)
  const fakeAgy = writeFakeAgy(bin, 10)
  const script = `
    import { fetchAntigravity } from "~/usage/antigravity.ts"
    void fetchAntigravity(undefined, process.env.FIXTURE_AGY, 10_000)
    setTimeout(() => process.exit(0), 500)
  `
  try {
    const run = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...process.env, TMPDIR: tmp, FIXTURE_AGY: fakeAgy },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(run.exitCode).toBe(0)
    await Bun.sleep(100)
    expect(alive(Number(readFileSync(join(bin, "helper.pid"), "utf8")))).toBe(false)
    expect(readdirSync(tmp)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
