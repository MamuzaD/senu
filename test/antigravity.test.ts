import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { antigravityEnv, antigravityLaunch } from "~/antigravity.ts"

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
