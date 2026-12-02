import { join } from "node:path"

import { antigravityCallerProfiles } from "~/antigravity.ts"
import type { Config, Profile } from "~/config.ts"
import { canonical, home } from "~/paths.ts"
import { profileKey, selectProfiles } from "~/profiles.ts"

/** Every caller sees every profile until `[privacy] restricted` names some. Then any restricted
 * or unrecognized signal wins over a personal signal. A caller with no agent signal is
 * restricted too, unless `terminal` marks it as the user's own shell: agent shells always carry
 * a signal, but Codex MCP children can lose theirs. */
export function allowedProfiles(
  config: Config,
  env = process.env,
  narrow?: string | string[],
  terminal = false,
): Profile[] {
  const values = typeof narrow === "string" ? [narrow] : narrow
  const matched: Profile[][] = []
  if (env.CODEX_HOME || env.CODEX_THREAD_ID) {
    const path = canonical(env.CODEX_HOME || join(home, ".codex"))
    matched.push(config.profiles.filter((p) => p.kind === "codex" && canonical(p.home) === path))
  }
  if (
    env.CLAUDE_CONFIG_DIR ||
    env.CLAUDECODE ||
    env.CLAUDE_CODE_SESSION_ID ||
    env.CLAUDE_SESSION_ID
  ) {
    const path = canonical(env.CLAUDE_CONFIG_DIR || join(home, ".claude"))
    matched.push(config.profiles.filter((p) => p.kind === "claude" && canonical(p.home) === path))
  }
  // An agy agent's shells carry its conversation id. The language server address alone is also
  // set in the Antigravity editor's own terminals, so it doesn't mark an agent.
  if (env.ANTIGRAVITY_CONVERSATION_ID) matched.push(antigravityCallerProfiles(config.profiles, env))
  const restricted = config.privacy?.restricted ?? []
  if (!restricted.length) return selectProfiles(config.profiles, values)
  const names = new Set(
    matched
      .flat()
      .filter((p) => restricted.includes(p.name))
      .map((p) => p.name),
  )
  const unknown = (!matched.length && !terminal) || matched.some((ps) => !ps.length)
  const visible = config.profiles.filter((p) => {
    if (names.size) return names.has(p.name)
    return !unknown || restricted.includes(p.name)
  })
  // Validate against configured profiles, but never disclose hidden keys in errors.
  try {
    const selected = new Set(selectProfiles(config.profiles, values))
    return visible.filter((p) => selected.has(p))
  } catch {
    throw new Error(`unknown profile selection (have ${visible.map(profileKey).join(", ")})`)
  }
}
