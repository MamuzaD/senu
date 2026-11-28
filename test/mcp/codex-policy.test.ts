import { afterEach, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { codexPolicy as translate, inside, readRollout } from "~/mcp/codex-policy.ts"

const codexPolicy = (file: string, cwd: string, roots?: string[]) =>
  translate(readFileSync(file, "utf8"), cwd, roots)

import { cleanup, setup } from "../chats.ts"

afterEach(cleanup)

function caller() {
  const { root } = setup()
  const file = join(root, "rollout.jsonl")
  const profile = {
    type: "managed",
    network: "restricted",
    file_system: {
      type: "restricted",
      entries: [
        { path: { type: "special", value: { kind: "root" } }, access: "read" },
        { path: { type: "path", path: root }, access: "write" },
        { path: { type: "special", value: { kind: "slash_tmp" } }, access: "write" },
        { path: { type: "special", value: { kind: "tmpdir" } }, access: "write" },
        { path: { type: "path", path: join(root, ".git") }, access: "read" },
      ],
    },
  }
  const payload = {
    cwd: root,
    approval_policy: "never",
    approvals_reviewer: "auto_review",
    permission_profile: profile,
  }
  const write = (value: unknown = payload, version = "0.169.0", tail = "") =>
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session_meta", payload: { cli_version: version } }),
        JSON.stringify({ type: "turn_context", payload: value }, null, 0).replaceAll(":", ": "),
        tail,
      ].join("\n"),
    )
  write()
  return { root, file, profile, payload, write }
}

test("canonical workspace permissions override hostile legacy defaults and keep the reviewer", () => {
  const c = caller()
  c.write({ ...c.payload, sandbox_policy: { type: "danger-full-access" } })
  expect(codexPolicy(c.file, c.root)).toEqual({
    approval_policy: "never",
    approvals_reviewer: "auto_review",
    default_permissions: ":workspace",
  })
})

test("a rule repeated with the same access is one rule, as /tmp and tmpdir are on Linux", () => {
  const c = caller()
  const rules = (access: string) => ({
    ...c.payload,
    permission_profile: {
      ...c.profile,
      file_system: {
        ...c.profile.file_system,
        entries: [
          ...c.profile.file_system.entries,
          { path: { type: "path", path: "/tmp" }, access },
        ],
      },
    },
  })
  c.write(rules("write"))
  expect(codexPolicy(c.file, c.root).default_permissions).toBe(":workspace")
  c.write(rules("read"))
  expect(() => codexPolicy(c.file, c.root)).toThrow("conflicting Codex filesystem rules")
})

test("custom deny rules and omitted temporary roots are rejected rather than widened", () => {
  const c = caller()
  c.write({
    ...c.payload,
    permission_profile: {
      ...c.profile,
      file_system: {
        ...c.profile.file_system,
        entries: [
          ...c.profile.file_system.entries,
          { path: { type: "path", path: join(c.root, "secret") }, access: "deny" },
        ],
      },
    },
  })
  expect(() => codexPolicy(c.file, c.root)).toThrow("custom Codex policy")
  c.write({
    ...c.payload,
    permission_profile: {
      ...c.profile,
      file_system: {
        type: "restricted",
        entries: c.profile.file_system.entries.filter(
          (entry) => entry.path.type !== "special" || entry.path.value?.kind === "root",
        ),
      },
    },
  })
  expect(() => codexPolicy(c.file, c.root)).toThrow("temporary-directory restrictions")
})

test("a folder whose name starts with .. is inside, so its read rule isn't dropped", () => {
  expect(inside("/w/..private", "/w")).toBe(true)
  expect(inside("/w/a/..b", "/w")).toBe(true)
  expect(inside("/w", "/w")).toBe(true)
  expect(inside("/", "/w")).toBe(false)
  expect(inside("/w2", "/w")).toBe(false)
  expect(inside("/x/w", "/w")).toBe(false)
})

test("read-only callers stay read-only even when legacy flags disagree", () => {
  const c = caller()
  c.write({
    ...c.payload,
    sandbox_policy: { type: "danger-full-access" },
    permission_profile: {
      ...c.profile,
      file_system: {
        type: "restricted",
        entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }],
      },
    },
  })
  expect(codexPolicy(c.file, c.root)).toMatchObject({
    default_permissions: ":read-only",
    approval_policy: "never",
  })
})

test("an untrusted caller's approval policy, the strictest, passes to its child as is", () => {
  const c = caller()
  c.write({ ...c.payload, approval_policy: "untrusted" })
  expect(codexPolicy(c.file, c.root)).toMatchObject({
    default_permissions: ":workspace",
    approval_policy: "untrusted",
  })
})

test("missing, malformed, future and weaker approval policies never fall back to defaults", () => {
  const c = caller()
  expect(() => codexPolicy(join(c.root, "missing"), c.root)).toThrow()
  for (const payload of [
    {},
    { ...c.payload, permission_profile: { type: "external", network: "restricted" } },
    { ...c.payload, permission_profile: { ...c.profile, network: "enabled" } },
  ]) {
    c.write(payload)
    expect(() => codexPolicy(c.file, c.root)).toThrow()
  }
  // Senu doesn't pin Codex versions; a policy it can read is translated whatever the version
  c.write(c.payload, "0.999.0")
  expect(codexPolicy(c.file, c.root).default_permissions).toBe(":workspace")
  c.write()
  writeFileSync(c.file, '{"type": "turn_context", "payload":')
  expect(() => codexPolicy(c.file, c.root)).toThrow()
})

test("a different cwd cannot become an extra workspace grant", () => {
  const c = caller()
  const elsewhere = join(c.root, "elsewhere")
  mkdirSync(elsewhere)
  expect(() => codexPolicy(c.file, elsewhere)).toThrow("caller's cwd")
  // Full access has no roots to keep, so its child may work anywhere
  c.write({ ...c.payload, permission_profile: { type: "disabled" } })
  expect(codexPolicy(c.file, elsewhere).default_permissions).toBe(":danger-full-access")
})

test("symbolic workspace roots require live metadata and preserve only supported roots", () => {
  const c = caller()
  c.write({
    ...c.payload,
    permission_profile: {
      ...c.profile,
      file_system: {
        type: "restricted",
        entries: [
          { path: { type: "special", value: { kind: "root" } }, access: "read" },
          { path: { type: "special", value: { kind: "project_roots" } }, access: "write" },
          { path: { type: "path", path: "/tmp" }, access: "write" },
          { path: { type: "path", path: tmpdir() }, access: "write" },
        ],
      },
    },
  })
  expect(() => codexPolicy(c.file, c.root)).toThrow("live root metadata")
  expect(codexPolicy(c.file, c.root, [c.root]).default_permissions).toBe(":workspace")
})

test("the latest complete turn wins and on-failure keeps its documented alias", () => {
  const c = caller()
  c.write({ ...c.payload, approval_policy: "on-failure", approvals_reviewer: "user" })
  writeFileSync(
    c.file,
    JSON.stringify({ type: "session_meta", payload: { cli_version: "0.169.0" } }) +
      "\n" +
      JSON.stringify({ type: "turn_context", payload: c.payload }) +
      "\n" +
      JSON.stringify({
        type: "turn_context",
        payload: { ...c.payload, approval_policy: "on-failure", approvals_reviewer: "user" },
      }) +
      "\n",
  )
  expect(codexPolicy(c.file, c.root).approval_policy).toBe("on-request")
  expect(codexPolicy(c.file, c.root).approvals_reviewer).toBe("user")
})

test("a record still being written is waited for, never skipped for the one before it", async () => {
  const c = caller()
  const partial = '{"type": "turn_context", "payload": {"approval_policy": "on-req'
  const full = { ...c.payload, permission_profile: { type: "disabled" } }
  c.write(full, "0.169.0", partial)
  expect(String(await readRollout(c.file).catch((e: unknown) => e))).toContain(
    "still being written",
  )
  // The wait doesn't block the server, so a record finished meanwhile is read
  const reading = readRollout(c.file)
  c.write(full, "0.169.0")
  expect(translate(await reading, c.root).default_permissions).toBe(":danger-full-access")
})

test("a record that only quotes a type name is not mistaken for one", () => {
  const c = caller()
  c.write(
    c.payload,
    "0.169.0",
    JSON.stringify({ type: "response_item", payload: { text: '"turn_context" "session_meta"' } }) +
      "\n",
  )
  expect(codexPolicy(c.file, c.root).default_permissions).toBe(":workspace")
  c.write(c.payload, "0.169.0", '{"type": "turn_context", "payload":\n')
  expect(() => codexPolicy(c.file, c.root)).toThrow()
})
