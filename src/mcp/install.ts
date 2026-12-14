import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import type { Config, Profile } from "~/config.ts"
import { home, selfCommand } from "~/paths.ts"
import { profileKey } from "~/profiles.ts"

const SENU = `(?:senu|"senu"|'senu')`
const TABLE = new RegExp(String.raw`^\[\s*mcp_servers\s*\.\s*${SENU}\s*(\.[^\]]+)?\]`)
const ROOT_KEY = new RegExp(String.raw`^\s*mcp_servers\s*\.\s*${SENU}\s*[.=]`)
const SERVERS_KEY = new RegExp(String.raw`^\s*${SENU}\s*[.=]`)

/** Everything in a config besides senu's entry, or undefined when it does not parse. */
function others(toml: string): unknown {
  try {
    const config = Bun.TOML.parse(toml) as { mcp_servers?: Record<string, unknown> }
    delete config.mcp_servers?.senu
    if (config.mcp_servers && !Object.keys(config.mcp_servers).length) delete config.mcp_servers
    return config
  } catch {
    return undefined
  }
}

/** The config without senu's tables and keys, checked to have kept everything else. */
function stripSenu(text: string, next: (rest: string) => string): string {
  const kept: string[] = []
  let ours = false
  let key: RegExp | undefined = ROOT_KEY
  for (const line of text.split("\n")) {
    const head = line.trimStart()
    if (head.startsWith("[")) {
      ours = TABLE.test(head)
      key = /^\[\s*mcp_servers\s*\]/.test(head) ? SERVERS_KEY : undefined
    }
    if (!ours && !key?.test(line)) kept.push(line)
  }
  const result = next(kept.join("\n").trimEnd())
  const before = others(text)
  if (before !== undefined && !Bun.deepEquals(before, others(result)))
    throw new Error("config.toml defines senu in a form this cannot replace; remove it and retry")
  return result
}

/** Codex strips an MCP server's environment, so its table pins the profile home and forwards
 * the variables Rex discovery reads, and those WSL needs to run Windows Rex. Replaces any
 * earlier `senu` table. */
export function codexConfig(text: string, command: string[], codexHome: string): string {
  const table = [
    "[mcp_servers.senu]",
    `command = ${JSON.stringify(command[0])}`,
    `args = ${JSON.stringify([...command.slice(1), "mcp"])}`,
    'env_vars = ["TMUX", "REX_BLOCK", "REX_SERVER", "REX_BIN_DIR", "WSL_DISTRO_NAME", "WSL_INTEROP"]',
    "",
    "[mcp_servers.senu.env]",
    `CODEX_HOME = ${JSON.stringify(codexHome)}`,
  ].join("\n")
  return stripSenu(text, (rest) => `${rest ? `${rest}\n\n` : ""}${table}\n`)
}

/** The config with senu's entry removed, or null when it has none. */
export function codexConfigWithout(text: string): string | null {
  const next = stripSenu(text, (rest) => (rest ? `${rest}\n` : ""))
  if (hasSenu(next))
    throw new Error("config.toml defines senu in a form this cannot remove; remove it by hand")
  return next.trimEnd() === text.trimEnd() ? null : next
}

function hasSenu(toml: string): boolean {
  try {
    const config = Bun.TOML.parse(toml) as { mcp_servers?: Record<string, unknown> }
    return config.mcp_servers?.senu !== undefined
  } catch {
    return false
  }
}

function replaceFile(path: string, text: string) {
  const target = existsSync(path) ? realpathSync(path) : path
  const tmp = `${target}.${process.pid}.tmp`
  writeFileSync(tmp, text, existsSync(target) ? { mode: statSync(target).mode } : {})
  renameSync(tmp, target)
}

/** Runs `claude mcp ...` under the profile's config dir. */
function claudeMcp(p: Profile, binary: string) {
  // Claude keeps the default profile's servers in ~/.claude.json only while this is unset.
  const { CLAUDE_CONFIG_DIR: _, ...env } = process.env
  if (p.home !== join(home, ".claude")) env.CLAUDE_CONFIG_DIR = p.home
  return async (...args: string[]) => {
    const proc = Bun.spawn([binary, "mcp", ...args], { env, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (code) throw new Error(err.trim() || out.trim())
  }
}

async function claude(p: Profile, command: string[], binary: string): Promise<void> {
  const run = claudeMcp(p, binary)
  // `add` keeps an existing entry, which would leave a stale binary path in place. `remove`
  // fails when there is none.
  await run("remove", "--scope", "user", "senu").catch(() => {})
  await run("add", "--scope", "user", "senu", "--", ...command, "mcp")
}

type Binaries = { claude: string | null; codex: string | null }
const whichBinaries = (): Binaries => ({ claude: Bun.which("claude"), codex: Bun.which("codex") })

/** Runs `act` for each Claude and Codex profile it can reach, printing a status line for each. */
async function eachProfile(
  config: Config,
  binaries: Binaries,
  act: (p: Profile, binary: string) => Promise<string>,
): Promise<number> {
  let failed = false
  for (const p of config.profiles) {
    if (p.kind !== "claude" && p.kind !== "codex") continue
    let status: string
    try {
      const binary = binaries[p.kind]
      if (!existsSync(p.home)) status = "skipped, no such folder"
      else if (!binary) status = `skipped, ${p.kind} is not installed`
      else status = await act(p, binary)
    } catch (e) {
      failed = true
      status = `failed: ${e instanceof Error ? e.message : String(e)}`
    }
    console.log(`${profileKey(p)}  ${status}`)
  }
  return failed ? 1 : 0
}

export async function installCommand(
  config: Config,
  command = selfCommand(),
  binaries = whichBinaries(),
): Promise<number> {
  const code = await eachProfile(config, binaries, async (p, binary) => {
    if (p.kind === "claude") await claude(p, command, binary)
    else {
      const path = join(p.home, "config.toml")
      const text = existsSync(path) ? readFileSync(path, "utf8") : ""
      replaceFile(path, codexConfig(text, command, p.home))
    }
    return "registered"
  })
  console.log("Restart running sessions to load it.")
  return code
}

export async function uninstallCommand(
  config: Config,
  binaries = whichBinaries(),
): Promise<number> {
  const code = await eachProfile(config, binaries, async (p, binary) => {
    if (p.kind === "claude") {
      try {
        await claudeMcp(p, binary)("remove", "--scope", "user", "senu")
        return "removed"
      } catch (e) {
        if (/no mcp server named|not found/i.test(e instanceof Error ? e.message : ""))
          return "not registered"
        throw e
      }
    }
    const path = join(p.home, "config.toml")
    const next = existsSync(path) ? codexConfigWithout(readFileSync(path, "utf8")) : null
    if (next === null) return "not registered"
    replaceFile(path, next)
    return "removed"
  })
  console.log("Restart running sessions to unload it.")
  return code
}
