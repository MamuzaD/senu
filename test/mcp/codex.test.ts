import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  CEILINGS,
  CodexClient,
  codexSocket,
  deliverCodex,
  inheritedApplied,
  policyLevel,
  prepareCodex,
  threadLevel,
  underCeiling,
} from "~/mcp/codex.ts"
import { DeliveryUncertainError } from "~/mcp/delivery.ts"

import { cleanup, setup } from "../chats.ts"

afterEach(cleanup)

function fixture(handler: (method: string, params: Record<string, unknown>) => unknown) {
  const { root } = setup()
  mkdirSync(join(root, "app-server-control"))
  const requests: { method: string; params: Record<string, unknown> }[] = []
  const server = Bun.serve({
    unix: codexSocket(root),
    fetch(request, host) {
      if (host.upgrade(request)) return
      return new Response("WebSocket required", { status: 400 })
    },
    websocket: {
      message(socket, data) {
        const message = JSON.parse(String(data))
        if (message.id === undefined) return
        requests.push(message)
        if (message.method === "initialize") {
          socket.send(JSON.stringify({ id: message.id, result: {} }))
          return
        }
        const result = handler(message.method, message.params)
        if (result === "disconnect") {
          socket.close()
          return
        }
        socket.send(
          JSON.stringify(
            result instanceof Error
              ? { id: message.id, error: { code: -32600, message: result.message } }
              : { id: message.id, result },
          ),
        )
      },
    },
  })
  return { root, requests, close: () => server.stop(true) }
}

test("native Codex delivery submits tool output without resuming or overriding a thread", async () => {
  const f = fixture((method, params) => {
    expect(method).toBe("turn/start")
    expect(params).toEqual({
      threadId: "target",
      input: [],
      toolOutput: { name: "senu_message", output: "hello" },
    })
    return { turn: { id: "active-or-new" } }
  })
  try {
    expect(await deliverCodex({ home: f.root, sessionId: "target" }, "hello")).toContain(
      "tool output",
    )
    expect(f.requests.map((request) => request.method)).toEqual(["initialize", "turn/start"])
  } finally {
    await f.close()
  }
})

test("a provider refusal is rejected without cold resume or retry", async () => {
  const f = fixture(() => new Error("direct input is not allowed"))
  try {
    const error = await deliverCodex({ home: f.root, sessionId: "target" }, "hello").catch(
      (reason: unknown) => reason,
    )
    expect(String(error)).toContain("direct input")
    expect(f.requests.map((request) => request.method)).toEqual(["initialize", "turn/start"])
  } finally {
    await f.close()
  }
})

test("a disconnect after submission is uncertain and is never retried", async () => {
  const f = fixture(() => "disconnect")
  try {
    const error = await deliverCodex({ home: f.root, sessionId: "target" }, "hello").catch(
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(DeliveryUncertainError)
    expect(f.requests.filter((request) => request.method === "turn/start")).toHaveLength(1)
  } finally {
    await f.close()
  }
})

test("requests over one connection remain correlated", async () => {
  const f = fixture((method) => ({ method }))
  const client = await CodexClient.connect(f.root)
  try {
    expect(await Promise.all([client.request("one", {}), client.request("two", {})])).toEqual([
      { method: "one" },
      { method: "two" },
    ])
  } finally {
    client.close()
    await f.close()
  }
})

test("an embedded target keeps native queue delivery in its own profile", async () => {
  const { root } = setup()
  const binary = join(root, "codex-fixture")
  const capture = join(root, "capture.json")
  writeFileSync(
    binary,
    `#!${process.execPath}\nawait Bun.write(${JSON.stringify(capture)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.CODEX_HOME }));`,
  )
  chmodSync(binary, 0o755)
  expect(await deliverCodex({ home: root, sessionId: "target" }, "hello", binary)).toContain(
    "embedded",
  )
  expect(JSON.parse(readFileSync(capture, "utf8"))).toEqual({
    args: ["queue", "--thread", "target", "--message", "hello"],
    home: root,
  })
})

test("a started thread's permissions are ranked, and anything unreadable is unrestricted", () => {
  const started = (sandbox: string, approvalPolicy: unknown, approvalsReviewer = "user") => ({
    approvalPolicy,
    approvalsReviewer,
    sandbox: { type: sandbox },
  })
  expect(threadLevel(started("readOnly", "never"))).toBe(0)
  expect(threadLevel(started("readOnly", "on-request"))).toBe(0)
  // A reviewer, not the user, would approve a read-only thread's escalations
  expect(threadLevel(started("readOnly", "on-request", "auto_review"))).toBe(2)
  expect(threadLevel(started("readOnly", { granular: {} }, "auto_review"))).toBe(2)
  expect(threadLevel(started("readOnly", "never", "auto_review"))).toBe(0)
  expect(threadLevel(started("workspaceWrite", "on-request"))).toBe(1)
  expect(threadLevel(started("workspaceWrite", "on-request", "auto_review"))).toBe(2)
  // Nobody reviews what a workspace that never asks runs
  expect(threadLevel(started("workspaceWrite", "never"))).toBe(3)
  expect(threadLevel(started("workspaceWrite", { granular: {} }))).toBe(3)
  expect(threadLevel(started("workspaceWrite", "untrusted"))).toBe(1)
  const open = { ...started("workspaceWrite", "on-request"), sandbox: { type: "workspaceWrite" } }
  expect(threadLevel({ ...open, sandbox: { ...open.sandbox, networkAccess: true } })).toBe(2)
  expect(threadLevel({ ...open, sandbox: { ...open.sandbox, writableRoots: ["/"] } })).toBe(3)
  expect(threadLevel({ ...open, sandbox: { ...open.sandbox, writableRoots: [] } })).toBe(1)
  expect(threadLevel(started("dangerFullAccess", "on-request"))).toBe(3)
  expect(threadLevel(started("externalSandbox", "on-request"))).toBe(3)
  expect(threadLevel({})).toBe(3)
  const applied = (level: 0 | 1 | 2, sandbox: string) => ({
    ...started(sandbox, CEILINGS[level].approval_policy, CEILINGS[level].approvals_reviewer),
    activePermissionProfile: { id: CEILINGS[level].default_permissions },
  })
  expect(underCeiling(applied(0, "readOnly"), 0)).toBe(true)
  expect(underCeiling(applied(2, "workspaceWrite"), 2)).toBe(true)
  // The right rank from the wrong settings is not what was asked for
  expect(underCeiling(applied(0, "readOnly"), 1)).toBe(false)
  expect(underCeiling(applied(1, "dangerFullAccess"), 1)).toBe(false)
  expect(underCeiling(started("readOnly", "on-request"), 0)).toBe(false)
  expect(CEILINGS.map((c) => c.default_permissions)).toEqual([
    ":read-only",
    ":workspace",
    ":workspace",
  ])
})

test("a Codex caller ranks as a thread started under its settings would", () => {
  const policy = (
    default_permissions: string,
    approval_policy: string,
    approvals_reviewer = "user",
  ) => policyLevel({ default_permissions, approval_policy, approvals_reviewer })
  expect(policy(":danger-full-access", "never")).toBe(3)
  expect(policy(":read-only", "on-request")).toBe(0)
  expect(policy(":read-only", "on-request", "auto_review")).toBe(2)
  expect(policy(":workspace", "on-request")).toBe(1)
  expect(policy(":workspace", "untrusted")).toBe(1)
  expect(policy(":workspace", "on-request", "auto_review")).toBe(2)
  expect(policy(":workspace", "never")).toBe(3)
})

test("a Codex caller's child thread with more access than the caller is discarded", async () => {
  const id = "11111111-1111-4111-8111-111111111111"
  const started = (type: string, approvalPolicy: string, profile = ":workspace") => ({
    thread: { id },
    approvalPolicy,
    approvalsReviewer: "user",
    activePermissionProfile: { id: profile },
    sandbox: { type, networkAccess: false, writableRoots: [] },
  })
  let thread = started("workspaceWrite", "never")
  const f = fixture((method) => (method === "thread/start" ? thread : {}))
  const binary = join(f.root, "codex-daemon")
  writeFileSync(
    binary,
    `#!${process.execPath}\nconsole.log(JSON.stringify({ appServerVersion: "0.172.0" }))`,
  )
  chmodSync(binary, 0o755)
  const policy = {
    default_permissions: ":workspace",
    approval_policy: "on-request",
    approvals_reviewer: "user",
  }
  const inherited = { inherited: policy }
  try {
    const refused = await prepareCodex(f.root, "/w", policy, undefined, inherited, binary).catch(
      (e: unknown) => e,
    )
    expect(String(refused)).toContain("more access than the caller has")
    expect(f.requests.map((r) => r.method)).toEqual([
      "initialize",
      "thread/start",
      "thread/archive",
    ])
    // Never swapped for a ceiling of Senu's own
    expect(f.requests.filter((r) => r.method === "thread/start")).toHaveLength(1)
    thread = started("workspaceWrite", "on-request")
    expect(await prepareCodex(f.root, "/w", policy, undefined, inherited, binary)).toMatchObject({
      sessionId: id,
    })
  } finally {
    await f.close()
  }
})

test("a Codex caller's child must get exactly the caller's settings, not just their rank", () => {
  const thread = (
    type: string,
    approvalPolicy: string,
    profile: string,
    extra: Record<string, unknown> = {},
  ) => ({
    approvalPolicy,
    approvalsReviewer: "user",
    activePermissionProfile: { id: profile },
    sandbox: { type, networkAccess: false, writableRoots: [], ...extra },
  })
  const policy = (default_permissions: string, approval_policy: string) => ({
    default_permissions,
    approval_policy,
    approvals_reviewer: "user",
  })
  const never = policy(":workspace", "never")
  expect(inheritedApplied(thread("workspaceWrite", "never", ":workspace"), never)).toBe(true)
  // A workspace that never asks ranks with full access, so the rank alone would accept it
  expect(inheritedApplied(thread("dangerFullAccess", "never", ":danger-full-access"), never)).toBe(
    false,
  )
  expect(inheritedApplied(thread("dangerFullAccess", "never", ":workspace"), never)).toBe(false)
  expect(
    inheritedApplied(
      thread("workspaceWrite", "never", ":workspace", { writableRoots: ["/"] }),
      never,
    ),
  ).toBe(false)
  expect(
    inheritedApplied(
      thread("workspaceWrite", "never", ":workspace", { networkAccess: true }),
      never,
    ),
  ).toBe(false)
  // Untrusted and on-request rank alike but aren't the same
  const untrusted = policy(":workspace", "untrusted")
  expect(inheritedApplied(thread("workspaceWrite", "on-request", ":workspace"), untrusted)).toBe(
    false,
  )
  expect(inheritedApplied(thread("workspaceWrite", "untrusted", ":workspace"), untrusted)).toBe(
    true,
  )
  const readOnly = policy(":read-only", "on-request")
  expect(inheritedApplied(thread("readOnly", "on-request", ":read-only"), readOnly)).toBe(true)
  expect(inheritedApplied(thread("workspaceWrite", "on-request", ":read-only"), readOnly)).toBe(
    false,
  )
  expect(inheritedApplied({}, policy(":danger-full-access", "never"))).toBe(true)
  expect(inheritedApplied({}, readOnly)).toBe(false)
})
