import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { antigravityLaunch } from "~/antigravity.ts"
import { defaultConfig } from "~/config.ts"
import { explainWith } from "~/detect/engine.ts"
import { bundledManifest, parseAgent } from "~/detect/manifest.ts"
import { agentFromProcess } from "~/detect/panes.ts"
import { allowedProfiles } from "~/privacy.ts"
import { readThread } from "~/search/read.ts"
import { searchThreads } from "~/search/search.ts"
import { antigravityMessage, antigravityThreads, antigravityTools } from "~/threads/antigravity.ts"
import { launchFor } from "~/threads/resume.ts"
import { agyArgvGeminiDir, agyArgvSession, parseAntigravityLsof } from "~/threads/running.ts"
import { preview } from "~/threads/thread.ts"

describe("antigravity detection", () => {
  test("parses agy and antigravity and classifies working, blocked, and idle screens", () => {
    expect(parseAgent("agy")).toBe("antigravity")
    expect(parseAgent("agy.1796200374449180000.old")).toBe("antigravity")
    expect(parseAgent("antigravity")).toBe("antigravity")
    expect(
      agentFromProcess("agy.17962003744", () => ["/usr/local/bin/agy.1796200374449180000.old"]),
    ).toBe("antigravity")
    const manifest = bundledManifest("antigravity")
    expect(
      explainWith(manifest, "antigravity", {
        screen: "Running tests...\nesc to cancel\n",
        oscTitle: "",
      }).state,
    ).toBe("working")
    expect(
      explainWith(manifest, "antigravity", {
        screen:
          "Requesting permission for:\n   bun test\nRun this command?\n> 1. Yes, run command\n  ↑/↓ Navigate\n",
        oscTitle: "",
      }).state,
    ).toBe("blocked")
    expect(
      explainWith(manifest, "antigravity", {
        screen: "log line mentioning Requesting permission for: something\n? for shortcuts\n",
        oscTitle: "",
      }).state,
    ).toBe("idle")
    expect(
      explainWith(manifest, "antigravity", {
        screen: "Done.\n────────────────────\n>\n────────────────────\n",
        oscTitle: "",
      }).state,
    ).toBe("idle")
  })
})

describe("antigravity threads, resume, search, and read", () => {
  test("lists threads, previews turns, resumes in its own folders, searches, and reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "senu-agy-threads-"))
    const workspace = join(dir, "proj")
    mkdirSync(join(workspace, ".git"), { recursive: true })
    mkdirSync(join(workspace, "src"), { recursive: true })
    const skyFile = join(workspace, "src", "sky.tsx")
    const profileHome = join(dir, ".agy-school")
    const sessionId = "11111111-2222-3333-4444-555555555555"
    const logDir = join(
      profileHome,
      "antigravity-cli",
      "brain",
      sessionId,
      ".system_generated",
      "logs",
    )
    mkdirSync(logDir, { recursive: true })
    const transcript = join(logDir, "transcript.jsonl")
    const lines =
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-01T20:00:00Z",
          content:
            "<USER_REQUEST>\nFix the desert sky shader\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-01T20:00:05Z",
          model: "gemini-4-neon-medium",
          tool_calls: [
            null,
            { name: "read_file", args: { Path: JSON.stringify(skyFile) } },
            { name: "run_command", args: { CommandLine: '"bun test"' } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          created_at: "2026-12-01T20:00:06Z",
          content: "all tests passed",
        }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-01T20:00:10Z",
          model: "gemini-4-neon-medium",
          content: "Fixed the twilight gradient in sky.tsx.",
        }),
      ].join("\n") + "\n"
    writeFileSync(transcript, lines)
    writeFileSync(join(logDir, "transcript_full.jsonl"), lines)

    try {
      const profile = { kind: "antigravity" as const, name: "school", home: profileHome }
      const threads = antigravityThreads(profile)
      expect(threads).toHaveLength(1)
      const t = threads[0]!
      expect(t.sessionId).toBe(sessionId)
      expect(t.agent).toBe("antigravity")
      expect(t.title).toBe("Fix the desert sky shader")
      expect(t.cwd).toBe(workspace)

      expect(antigravityTools(JSON.parse(lines.split("\n")[1]!))).toEqual(["read", "run"])
      expect(antigravityMessage(JSON.parse(lines.split("\n")[0]!))).toEqual({
        fromUser: true,
        text: "Fix the desert sky shader",
      })

      const turns = preview(t, 10)
      expect(turns).toEqual([
        { fromUser: true, text: "Fix the desert sky shader" },
        { tools: { read: 1, run: 1 } },
        { fromUser: false, text: "Fixed the twilight gradient in sky.tsx." },
      ])

      const launch = launchFor(t)
      const unset = antigravityLaunch(profileHome).unset.flatMap((k) => ["-u", k])
      expect(unset).toContain("ANTIGRAVITY_CONVERSATION_ID")
      expect(launch.argv).toEqual([
        "env",
        ...unset,
        "agy",
        "--gemini_dir",
        profileHome,
        "--app_data_dir",
        "antigravity-cli",
        "--resume",
        sessionId,
      ])
      expect(launch.cwd).toBe(workspace)
      expect(launch.env).toEqual({})
      expect(launchFor({ ...t, cwd: join(dir, "deleted-dir") }).cwd).toBe(homedir())

      // Symlinked transcript pointing outside the profile must not be listed or title-searched.
      const outside = join(dir, "outside.jsonl")
      writeFileSync(
        outside,
        `${JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>\nSecret prompt\n</USER_REQUEST>" })}\n`,
      )
      const escapeLogs = join(
        profileHome,
        "antigravity-cli",
        "brain",
        "escape-conv",
        ".system_generated",
        "logs",
      )
      mkdirSync(escapeLogs, { recursive: true })
      symlinkSync(outside, join(escapeLogs, "transcript.jsonl"))
      expect(antigravityThreads(profile).map((x) => x.sessionId)).toEqual([sessionId])

      const config = { ...defaultConfig(), profiles: [profile] }
      const found = await searchThreads(
        config,
        { query: "twilight gradient", role: "assistant" },
        {},
        true,
      )
      expect(found.hits).toHaveLength(1)
      expect(found.hits[0]?.session).toBe(sessionId)
      expect(found.hits[0]?.cwd).toBe(workspace)

      const read = readThread(config, { session: sessionId, tools: false }, {}, true)
      expect(read.session).toBe(sessionId)
      expect(read.cwd).toBe(workspace)
      expect(read.turns.map((x) => [x.role, x.text])).toEqual([
        ["user", "Fix the desert sky shader"],
        ["assistant", "Fixed the twilight gradient in sky.tsx."],
      ])

      const lsofOut = [
        "p4404",
        `n${profileHome}/antigravity-cli/conversations/${sessionId}.db-shm`,
        `n${profileHome}/antigravity-cli/conversations/${sessionId}.db-wal`,
      ].join("\n")
      const holders = parseAntigravityLsof(lsofOut, (d) =>
        d === join(profileHome, "antigravity-cli", "conversations")
          ? "antigravity-school"
          : undefined,
      )
      expect(holders.get(4404)).toEqual([`antigravity-school:${sessionId}`])

      // Idle agy closes .db* files, so fall back to its always-open cli-*.log.
      const agyLogDir = join(profileHome, "antigravity-cli", "log")
      mkdirSync(agyLogDir, { recursive: true })
      const logFile = join(agyLogDir, "cli-20261202_023029.log")
      writeFileSync(
        logFile,
        `I1202 02:35:43 server.go:1887] Sending user message to conversation ${sessionId} (items=1)\n`,
      )
      const idleHolders = parseAntigravityLsof(
        `p97642\nn${logFile}\n`,
        () => undefined,
        new Map(),
        (d) => (d === agyLogDir ? "antigravity-school" : undefined),
      )
      expect(idleHolders.get(97642)).toEqual([`antigravity-school:${sessionId}`])

      // Restricted Antigravity callers must only see restricted profiles, even when launched with
      // `--gemini_dir` (where HOME stays the user's real home) and terminal=true.
      const workHome = join(dir, "work-home")
      mkdirSync(join(workHome, ".gemini", "antigravity-cli", "brain", "conv-work"), {
        recursive: true,
      })
      const privacyConfig = {
        ...defaultConfig(),
        profiles: [
          {
            kind: "antigravity" as const,
            name: "personal",
            home: join(homedir(), ".gemini", "antigravity-cli"),
          },
          { kind: "claude" as const, name: "personal", home: join(dir, ".claude") },
          {
            kind: "antigravity" as const,
            name: "work",
            home: join(workHome, ".gemini", "antigravity-cli"),
          },
        ],
        privacy: { restricted: ["work"] },
      }
      expect(
        allowedProfiles(
          privacyConfig,
          { HOME: homedir(), ANTIGRAVITY_CONVERSATION_ID: "conv-work" },
          undefined,
          true,
        ).map((p) => p.name),
      ).toEqual(["work"])
      // The editor's own terminals carry the language server address but no conversation.
      const editor = { HOME: homedir(), ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1" }
      expect(allowedProfiles(privacyConfig, editor, undefined, true)).toHaveLength(3)
      const noAgy = {
        ...privacyConfig,
        profiles: privacyConfig.profiles.filter((p) => p.kind !== "antigravity"),
      }
      expect(
        allowedProfiles(noAgy, { ...editor, ANTIGRAVITY_CONVERSATION_ID: "c" }, undefined, true),
      ).toEqual([])
      // Ambiguous session (no matching brain folder) with multiple Antigravity profiles fails closed.
      expect(
        allowedProfiles(
          privacyConfig,
          { HOME: homedir(), ANTIGRAVITY_CONVERSATION_ID: "conv-unknown" },
          undefined,
          true,
        ).map((p) => p.name),
      ).toEqual(["work"])

      // argv helpers reject traversal segments and extract --gemini_dir.
      expect(agyArgvSession(["agy", "--resume", "."])).toBeNull()
      expect(agyArgvSession(["agy", "--resume", ".."])).toBeNull()
      expect(agyArgvSession(["agy", "--resume", "../other"])).toBeNull()
      expect(agyArgvSession(["agy", "--resume", sessionId])).toBe(sessionId)
      expect(agyArgvGeminiDir(["agy", "--gemini_dir", workHome, "--resume", sessionId])).toBe(
        workHome,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
