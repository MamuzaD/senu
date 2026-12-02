import { existsSync, readdirSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

import type { Profile } from "~/config.ts"
import { canonical, home } from "~/paths.ts"

const APP_DIR = "antigravity-cli"
const DEFAULT_GEMINI_DIR = resolve(join(home, ".gemini"))

/** The `.gemini` folder behind an Antigravity profile home: its own `.gemini`, the parent of an
 * `antigravity-cli` folder, or the home itself. */
export function antigravityGeminiDir(profileHome: string): string {
  const resolved = resolve(profileHome)
  if (existsSync(join(resolved, ".gemini"))) return join(resolved, ".gemini")
  return basename(resolved) === APP_DIR ? dirname(resolved) : resolved
}

export const antigravityBrainDir = (profileHome: string) =>
  join(antigravityGeminiDir(profileHome), APP_DIR, "brain")

export const antigravityConvDir = (profileHome: string) =>
  join(antigravityGeminiDir(profileHome), APP_DIR, "conversations")

export const antigravityLogDir = (profileHome: string) =>
  join(antigravityGeminiDir(profileHome), APP_DIR, "log")

export function isValidAntigravitySessionId(id: string): boolean {
  return id.length > 0 && id !== "." && id !== ".." && !id.includes("/") && !id.includes("\\")
}

function isContainedIn(rootReal: string, path: string): boolean {
  try {
    const rel = relative(rootReal, realpathSync(path))
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  } catch {
    return false
  }
}

// Set by a running `agy` for its shells; a child `agy` that inherits them can attach to the
// caller's conversation. Settings in the same namespace, like ANTIGRAVITY_PROJECT_ID, stay.
const SESSION_VARS = [
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CSRF_TOKEN",
]
const FILE_TOKENS = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"

export interface AntigravityLaunch {
  args: string[]
  env: Record<string, string>
  /** Inherited variables to drop before starting `agy`. */
  unset: string[]
}

/** How to run `agy` under a profile. A non-default one gets its folders through `--gemini_dir`,
 * plus its token file when it keeps one, so `HOME` stays real for the agent's shells. */
export function antigravityLaunch(
  profileHome: string,
  inherited: NodeJS.ProcessEnv = process.env,
): AntigravityLaunch {
  const gemini = resolve(antigravityGeminiDir(profileHome))
  const custom = canonical(gemini) !== canonical(DEFAULT_GEMINI_DIR)
  const env: Record<string, string> =
    custom && existsSync(join(gemini, APP_DIR, "antigravity-oauth-token"))
      ? { [FILE_TOKENS]: "1" }
      : {}
  // Inside an agy session the token flag may be that session's profile's, set by its launch;
  // anywhere else it's the user's own choice, as on a machine without a keyring.
  const inSession = SESSION_VARS.some((k) => inherited[k])
  const names = inSession ? [...SESSION_VARS, FILE_TOKENS] : SESSION_VARS
  return {
    args: custom ? ["--gemini_dir", gemini, "--app_data_dir", APP_DIR] : [],
    env,
    unset: names.filter((k) => !(k in env)).toSorted(),
  }
}

/** `base` without the variables a launch drops, plus the ones it sets. */
export function antigravityEnv(
  launch: AntigravityLaunch,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base }
  for (const k of launch.unset) delete env[k]
  return { ...env, ...launch.env }
}

/** Identifies which configured Antigravity profile(s) own the calling `agy` session.
 * Uses `ANTIGRAVITY_CONVERSATION_ID` -> `brain/<id>` because `--gemini_dir` profiles keep `HOME`
 * real, so an id no profile holds matches none. Returns empty when ambiguous across multiple
 * profiles so callers fail closed. */
export function antigravityCallerProfiles<T extends Profile>(
  profiles: readonly T[],
  env: NodeJS.ProcessEnv = process.env,
): T[] {
  const agy = profiles.filter((p) => p.kind === "antigravity")
  if (!agy.length) return []
  const convId = env.ANTIGRAVITY_CONVERSATION_ID
  if (convId && isValidAntigravitySessionId(convId)) {
    return agy.filter((p) => {
      try {
        const brain = antigravityBrainDir(p.home)
        return isContainedIn(realpathSync(brain), join(brain, convId))
      } catch {
        return false
      }
    })
  }
  const callerGemini = canonical(join(env.HOME || home, ".gemini"))
  const byHome = agy.filter((p) => canonical(antigravityGeminiDir(p.home)) === callerGemini)
  if (agy.length > 1 && callerGemini === canonical(DEFAULT_GEMINI_DIR)) return []
  return byHome
}

/** Every conversation transcript in a profile, one per brain folder. */
export function antigravityTranscripts(
  profileHome: string,
): { sessionId: string; path: string; size: number; mtimeMs: number }[] {
  const root = antigravityBrainDir(profileHome)
  let rootReal: string
  let dirs
  try {
    // Contained in the brain folder as resolved, so a symlinked app or brain folder still counts.
    rootReal = realpathSync(root)
    dirs = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue
    const path = join(root, dir.name, ".system_generated", "logs", "transcript.jsonl")
    if (!isContainedIn(rootReal, path)) continue
    try {
      const st = statSync(path)
      found.push({ sessionId: dir.name, path, size: st.size, mtimeMs: st.mtimeMs })
    } catch {}
  }
  return found
}

/** The session a transcript belongs to: its brain folder's name. */
export const antigravitySessionId = (transcript: string) =>
  basename(dirname(dirname(dirname(transcript))))
