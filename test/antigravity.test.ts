import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import {
  antigravityCallerProfiles,
  antigravityEnv,
  antigravityLaunch,
  antigravityTranscripts,
} from "~/antigravity.ts"

const SESSION = ["ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_CSRF_TOKEN", "ANTIGRAVITY_LS_ADDRESS"]

describe("antigravityLaunch", () => {
  test("adds nothing for the default profile", () => {
    const none = { args: [], env: {}, unset: SESSION }
    expect(antigravityLaunch(join(homedir(), ".gemini", "antigravity-cli"), {})).toEqual(none)
    expect(antigravityLaunch(join(homedir(), ".gemini"), {})).toEqual(none)
  })

  test("points agy at another profile's folders and its token file", () => {
    const base = mkdtempSync(join(tmpdir(), "senu-agy-launch-"))
    try {
      const school = join(base, ".agy-school")
      mkdirSync(join(school, "antigravity-cli"), { recursive: true })
      const args = ["--gemini_dir", school, "--app_data_dir", "antigravity-cli"]
      expect(antigravityLaunch(join(school, "antigravity-cli"), {})).toEqual({
        args,
        env: {},
        unset: SESSION,
      })
      writeFileSync(join(school, "antigravity-cli", "antigravity-oauth-token"), "{}")
      expect(antigravityLaunch(school, {})).toEqual({
        args,
        env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
        unset: SESSION,
      })
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("drops a calling agy session's variables but keeps the user's settings", () => {
    const settings = { PATH: "/bin", ANTIGRAVITY_PROJECT_ID: "p", AGY_CLI_THEME: "dark" }
    const user = { ...settings, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }
    const caller = { ...user, ANTIGRAVITY_CONVERSATION_ID: "conv", ANTIGRAVITY_LS_ADDRESS: "a" }
    const defaultHome = join(homedir(), ".gemini")
    // Inside an agy session the token flag may be that session's profile's, so it goes too.
    expect(antigravityEnv(antigravityLaunch(defaultHome, caller), caller)).toEqual(settings)
    // Exported by the user, as without a keyring, it stays.
    expect(antigravityEnv(antigravityLaunch(defaultHome, user), user)).toEqual(user)
  })
})

describe("antigravity profile folders", () => {
  test("a symlinked app folder still lists its transcripts and owns its callers", () => {
    const base = mkdtempSync(join(tmpdir(), "senu-agy-link-"))
    try {
      const real = join(base, "disk", "antigravity-cli")
      const logs = join(real, "brain", "conv-1", ".system_generated", "logs")
      mkdirSync(logs, { recursive: true })
      writeFileSync(join(logs, "transcript.jsonl"), "{}\n")
      mkdirSync(join(base, "linked", ".gemini"), { recursive: true })
      const home = join(base, "linked", ".gemini", "antigravity-cli")
      symlinkSync(real, home)
      expect(antigravityTranscripts(home).map((t) => t.sessionId)).toEqual(["conv-1"])
      const profiles = [{ kind: "antigravity" as const, name: "linked", home }]
      const env = { HOME: base, ANTIGRAVITY_CONVERSATION_ID: "conv-1" }
      expect(antigravityCallerProfiles(profiles, env)).toEqual(profiles)
      // An id no profile holds matches none, whatever HOME says.
      const homeMatch = { HOME: join(base, "linked"), ANTIGRAVITY_CONVERSATION_ID: "elsewhere" }
      expect(antigravityCallerProfiles(profiles, homeMatch)).toEqual([])
      expect(antigravityCallerProfiles(profiles, { HOME: join(base, "linked") })).toEqual(profiles)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
