import { expect, spyOn, test } from "bun:test"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import * as children from "~/mcp/children.ts"
import { createServer } from "~/mcp/command.ts"

import { cleanup, setup } from "../chats.ts"

test("waiting for a reply picks the caller's watch back up after a restart", async () => {
  const { config } = setup()
  const resume = spyOn(children, "resumeWatch").mockResolvedValue(undefined)
  const client = new Client({ name: "test", version: "1" })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await createServer(config).connect(a)
  await client.connect(b)
  try {
    await client.callTool({
      name: "wait_for_reply",
      arguments: { message_id: crypto.randomUUID(), timeout_ms: 1 },
      _meta: { threadId: "caller" },
    })
    expect(resume).toHaveBeenCalledWith(config, "caller")
  } finally {
    await client.close()
    resume.mockRestore()
    cleanup()
  }
})
