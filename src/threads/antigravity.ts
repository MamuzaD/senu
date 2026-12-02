import { existsSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

import { antigravityTranscripts } from "~/antigravity.ts"
import type { Profile } from "~/config.ts"
import { home as userHome } from "~/paths.ts"
import { profileKey } from "~/profiles.ts"

import { threadKey, type Message, type Only, type Thread, type ToolKind } from "./thread.ts"
import { firstLine, headRecords } from "./transcript.ts"

export const ANTIGRAVITY_HEAD_BYTES = 128 << 10

const ANTIGRAVITY_TOOL_KINDS: Record<string, ToolKind> = {
  read_file: "read",
  view_file: "read",
  view_file_outline: "read",
  view_code_item: "read",
  list_dir: "read",
  edit_file: "edit",
  write_file: "edit",
  write_to_file: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  run_command: "run",
  command_status: "run",
  send_command_input: "run",
  manage_task: "run",
  grep_search: "search",
  find_by_name: "search",
  search_web: "web",
  read_url_content: "web",
  browser_subagent: "web",
  invoke_subagent: "agent",
  define_subagent: "agent",
  manage_subagents: "agent",
  send_message: "agent",
  swarm: "agent",
  run_workflow: "agent",
}

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/
const METADATA_BLOCK_RE =
  /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>/g

function extractUserText(raw: string): string {
  const match = USER_REQUEST_RE.exec(raw)
  if (match) return match[1]!.trim()
  return raw.replace(METADATA_BLOCK_RE, "").trim()
}

export function antigravityTools(r: Record<string, unknown>): ToolKind[] {
  if (r.type !== "PLANNER_RESPONSE" || !Array.isArray(r.tool_calls)) return []
  return r.tool_calls
    .filter((c): c is { name?: unknown } => !!c && typeof c === "object")
    .map((c) => {
      const name = typeof c.name === "string" ? c.name : ""
      return ANTIGRAVITY_TOOL_KINDS[name] ?? "other"
    })
}

export function antigravityMessage(r: Record<string, unknown>): Message | null {
  if (r.type === "USER_INPUT" && typeof r.content === "string") {
    const text = extractUserText(r.content)
    return text ? { fromUser: true, text } : null
  }
  if (r.type === "PLANNER_RESPONSE" && typeof r.content === "string") {
    const text = r.content.trim()
    return text ? { fromUser: false, text } : null
  }
  return null
}

const DIR_TOOLS = new Set(["list_dir", "find_by_name", "grep_search"])

/** Walks up from `dir` to its git root (stopping before `$HOME` or `/`), else returns `dir`. */
function workspaceRoot(dir: string): string {
  const stop = resolve(userHome)
  let cur = resolve(dir)
  for (;;) {
    if (cur === stop) return dir
    if (existsSync(join(cur, ".git"))) return cur
    const parent = dirname(cur)
    if (parent === cur) return dir
    cur = parent
  }
}

export function inferAntigravityCwd(head: Record<string, unknown>[]): string {
  let fallback = ""
  for (const r of head) {
    if (typeof r.cwd === "string" && r.cwd) return r.cwd
    if (r.type === "PLANNER_RESPONSE" && Array.isArray(r.tool_calls)) {
      for (const call of r.tool_calls) {
        if (!call || typeof call !== "object") continue
        const { name, args } = call as { name?: string; args?: Record<string, unknown> }
        const explicitCwd =
          typeof args?.Cwd === "string" ? args.Cwd : typeof args?.cwd === "string" ? args.cwd : ""
        const cleanCwd = explicitCwd.replace(/^"|"$/g, "")
        if (cleanCwd.startsWith("/")) return cleanCwd

        const dirArg =
          typeof args?.DirectoryPath === "string"
            ? args.DirectoryPath
            : typeof args?.SearchDirectory === "string"
              ? args.SearchDirectory
              : typeof args?.SearchPath === "string"
                ? args.SearchPath
                : ""
        const cleanDir = dirArg.replace(/^"|"$/g, "")
        if (
          cleanDir.startsWith("/") &&
          !cleanDir.includes("/.gemini/") &&
          !cleanDir.includes("/.agents/")
        )
          return workspaceRoot(cleanDir)

        if (!fallback) {
          const rawPath =
            typeof args?.Path === "string"
              ? args.Path
              : typeof args?.path === "string"
                ? args.path
                : ""
          const clean = rawPath.replace(/^"|"$/g, "")
          if (
            clean.startsWith("/") &&
            !clean.includes("/.gemini/") &&
            !clean.includes("/.agents/")
          ) {
            let isDir = DIR_TOOLS.has(name ?? "")
            if (!isDir) {
              try {
                isDir = statSync(clean).isDirectory()
              } catch {}
            }
            fallback = workspaceRoot(isDir ? clean : dirname(clean))
          }
        }
      }
    }
  }
  return fallback
}

export function antigravitySummary(
  head: Record<string, unknown>[],
): { title: string; cwd: string } | null {
  const firstPrompt = head.map(antigravityMessage).find((m) => m?.fromUser)
  if (!firstPrompt) return null
  const title = firstLine(firstPrompt.text)
  if (!title) return null
  return { title, cwd: inferAntigravityCwd(head) }
}

export function antigravityThreads(p: Profile, only?: Only): Thread[] {
  const threads: Thread[] = []
  for (const { sessionId, path, mtimeMs: updatedMs } of antigravityTranscripts(p.home)) {
    const asked = only?.ids.has(threadKey(profileKey(p), sessionId))
    if (only && !asked && updatedMs < (only.since ?? Infinity)) continue
    const summary = antigravitySummary(headRecords(path, ANTIGRAVITY_HEAD_BYTES))
    if (!summary) continue
    threads.push({
      sessionId,
      agent: "antigravity",
      profile: profileKey(p),
      home: p.home,
      ...summary,
      updatedMs,
      transcript: path,
    })
  }
  return threads
}
