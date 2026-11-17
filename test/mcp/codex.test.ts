import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { CodexClient, codexSocket, deliverCodex } from "~/mcp/codex.ts"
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
