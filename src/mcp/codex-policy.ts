import { realpathSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, resolve, relative, sep } from "node:path"

import { z } from "zod"

/** Whether `path` is `root` or below it. A folder named like `..private` is below; only `..`
 * itself or a step through it leaves. */
export function inside(path: string, root: string): boolean {
  const rest = relative(root, path)
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))
}

const access = z.enum(["read", "write", "deny"])
const special = z
  .object({
    type: z.literal("special"),
    value: z
      .object({
        kind: z.enum(["root", "minimal", "project_roots", "tmpdir", "slash_tmp"]),
        subpath: z.string().optional(),
      })
      .strict(),
  })
  .strict()
const filesystemPath = z.discriminatedUnion("type", [
  special,
  z.object({ type: z.literal("path"), path: z.string() }).strict(),
  z.object({ type: z.literal("glob_pattern"), pattern: z.string() }).strict(),
])
const managed = z
  .object({
    type: z.literal("managed"),
    file_system: z
      .object({
        type: z.literal("restricted"),
        entries: z.array(
          z
            .object({
              path: filesystemPath,
              access,
              missing_path_behavior: z.literal("skip").optional(),
            })
            .strict(),
        ),
        glob_scan_max_depth: z.number().int().positive().optional(),
      })
      .strict(),
    network: z.enum(["restricted", "enabled"]),
  })
  .strict()
const context = z.object({
  cwd: z.string(),
  approval_policy: z.enum(["never", "on-request", "on-failure", "untrusted"]),
  approvals_reviewer: z.enum(["user", "auto_review", "guardian_subagent"]),
  permission_profile: z.union([managed, z.object({ type: z.literal("disabled") }).strict()]),
})

/** A Codex caller's rollout once its last record is complete. The caller is mid-turn and still
 * appending; a record cut short could be a newer, stricter turn_context, so wait for it to
 * finish rather than read the one before it. */
export async function readRollout(rollout: string): Promise<string> {
  let text = await readFile(rollout, "utf8")
  for (let tries = 0; text && !text.endsWith("\n") && tries < 10; tries++) {
    await Bun.sleep(50)
    text = await readFile(rollout, "utf8")
  }
  if (text && !text.endsWith("\n"))
    throw new Error("The caller's Codex rollout is still being written; try the launch again")
  return text
}

/** Only translate a canonical Codex policy, from a rollout `readRollout` read. Unknown or
 * incomplete policies fail before spawn. */
export function codexPolicy(
  text: string,
  cwd: string,
  workspaceRoots?: string[],
): Record<string, unknown> {
  const lines = text.split("\n")
  const envelope = z.object({ type: z.string(), payload: z.unknown() })
  const last = (type: string) => {
    // Other records can quote the type name, so only the parsed type decides
    for (const line of lines.toReversed()) {
      if (!line.includes(`"${type}"`)) continue
      const parsed = envelope.parse(JSON.parse(line))
      if (parsed.type === type) return parsed.payload
    }
    throw new Error(`The caller's Codex rollout has no ${type}`)
  }
  const latest = context.parse(last("turn_context"))
  const config: Record<string, unknown> = {
    approval_policy:
      latest.approval_policy === "on-failure" ? "on-request" : latest.approval_policy,
    approvals_reviewer:
      latest.approvals_reviewer === "guardian_subagent" ? "auto_review" : latest.approvals_reviewer,
  }
  if (latest.permission_profile.type === "disabled")
    return { ...config, default_permissions: ":danger-full-access" }
  // Only a sandbox has roots, which resolve against the cwd
  if (realpathSync(latest.cwd) !== realpathSync(cwd))
    throw new Error("A Codex child must use its caller's cwd to preserve permission roots")
  const profile = latest.permission_profile
  if (profile.network === "enabled")
    throw new Error(
      "Cannot inherit network-enabled Codex policies without their proxy restrictions",
    )
  const filesystem: Record<string, string | number> = {}
  const grant = (key: string, mode: string) => {
    if (Object.hasOwn(filesystem, key) && filesystem[key] !== mode)
      throw new Error("Cannot preserve conflicting Codex filesystem rules")
    filesystem[key] = mode
  }
  for (const entry of profile.file_system.entries) {
    if (entry.missing_path_behavior && entry.access !== "read")
      throw new Error("Cannot preserve conditional Codex write rules")
    if (entry.path.type === "special" && entry.path.value.kind === "project_roots") {
      if (
        !workspaceRoots ||
        !workspaceRoots.length ||
        workspaceRoots.some((root) => !isAbsolute(root))
      )
        throw new Error(
          "Cannot safely inherit symbolic Codex workspace roots without live root metadata",
        )
      const subpath = entry.path.value.subpath ?? "."
      if (isAbsolute(subpath) || subpath.split(/[\\/]/).includes(".."))
        throw new Error("Cannot preserve this Codex workspace subpath")
      for (const root of workspaceRoots) {
        grant(resolve(root, subpath), entry.access)
      }
      continue
    }
    let key: string
    if (entry.path.type === "path") {
      key = entry.path.path
      if (!isAbsolute(key) || /[*?[\]{}]/.test(key))
        throw new Error("Cannot preserve this Codex filesystem path")
    } else if (entry.path.type === "glob_pattern") {
      if (entry.access !== "deny" || !isAbsolute(entry.path.pattern))
        throw new Error("Cannot preserve this Codex filesystem glob")
      key = entry.path.pattern
    } else {
      const value = entry.path.value
      if (value.kind !== "project_roots" && value.subpath !== undefined)
        throw new Error("Cannot preserve this Codex special path")
      switch (value.kind) {
        case "root":
          key = ":root"
          break
        case "minimal":
          key = ":minimal"
          break
        case "slash_tmp":
          key = "/tmp"
          break
        case "tmpdir":
          key = tmpdir()
          break
        case "project_roots":
          throw new Error("Unresolved Codex workspace roots")
      }
    }
    grant(key, entry.access)
  }
  if (profile.file_system.glob_scan_max_depth !== undefined)
    filesystem.glob_scan_max_depth = profile.file_system.glob_scan_max_depth
  // The native TUI starts title-generation threads on the same daemon. A transient named
  // profile is unavailable to those threads, so accept only policies built-ins can preserve.
  if (profile.file_system.glob_scan_max_depth !== undefined || filesystem[":root"] !== "read")
    throw new Error("Cannot preserve this custom Codex policy with native daemon sessions")
  const writes = Object.entries(filesystem)
    .filter(([, mode]) => mode === "write")
    .map(([path]) => path)
  for (const [path, mode] of Object.entries(filesystem)) {
    if (path === ":root") continue
    if (mode === "deny" || path.startsWith(":"))
      throw new Error("Cannot preserve this custom Codex policy with native daemon sessions")
    if (mode === "read" && writes.some((root) => inside(path, root))) {
      const metadata = [".git", ".agents", ".codex", ".aws"].some(
        (name) => path === resolve(cwd, name),
      )
      if (!metadata) throw new Error("Cannot preserve this custom Codex read restriction")
    }
  }
  if (writes.length === 0) return { ...config, default_permissions: ":read-only" }
  const expected = new Set([cwd, "/tmp", tmpdir()].map((path) => resolve(path)))
  const actual = new Set(writes.map((path) => resolve(path)))
  if (expected.size !== actual.size || [...expected].some((path) => !actual.has(path)))
    throw new Error("Cannot preserve custom Codex write roots or temporary-directory restrictions")
  return { ...config, default_permissions: ":workspace" }
}
