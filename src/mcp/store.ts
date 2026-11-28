import { Database } from "bun:sqlite"
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout } from "node:timers/promises"

import { stateDir } from "~/paths.ts"

import { DeliveryUncertainError } from "./delivery.ts"

export interface Message {
  message_id: string
  from: string
  to: string
  text: string
  reply_to: string | null
  /** `offered` is a reply held for its waiting sender to claim */
  status: "pending" | "offered" | "delivered" | "failed" | "uncertain"
  created_at: number
}

/** A session Senu opened: who asked for it, where it runs, and the reply it owes. */
export interface Launch {
  launch_id: string
  /** The caller and its request_id, so a retry finds this launch after an MCP restart */
  request_key: string | null
  parent: string
  /** Unknown for an embedded Codex until its thread appears */
  child: string | null
  agent: "claude" | "codex"
  profile: string
  cwd: string
  mux: string
  pane_id: string
  location: string
  message_id: string | null
  /** `opening` until its window opens; its pane and location are empty until then */
  state: "opening" | "open" | "ready" | "exited" | "gone"
  /** How the parent learned the outcome: the child `replied`, or Senu `claimed` and then
   * `reported` that it stopped without replying. Null while a result is owed. */
  result: "replied" | "claimed" | "reported" | "failed" | null
  /** When the result was claimed; a claim its server never finished can be taken over */
  claimed_at: number | null
  /** Whether the child was launched below unrestricted, which limits it to messaging its parent */
  capped: number
  /** Whether the parent was told this child is waiting on the user */
  nudged: number
  created_at: number
}

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const CLAIM_WINDOW_MS = 1000
/** How long a claimed report may stay unfinished before another server takes it over */
const STALE_CLAIM_MS = 60_000

/** The pane each launched thread was opened in, by `threadKey`; empty without a store. */
export function launchedPanes(path = join(stateDir, "messages.sqlite")): Map<string, string> {
  let db: Database | undefined
  try {
    db = new Database(path, { readonly: true })
    return new Map(
      db
        .query<{ child: string; pane_id: string }, [number]>(
          "SELECT child, pane_id FROM launches WHERE child IS NOT NULL AND state != 'opening' AND created_at > ? ORDER BY rowid",
        )
        .all(Date.now() - RETENTION_MS)
        .map((l) => [l.child, l.pane_id]),
    )
  } catch {
    return new Map()
  } finally {
    db?.close()
  }
}

/** Shared by CLI and MCP processes; a pending delivery is never an available reply. */
export class MessageStore {
  private db: Database

  constructor(path = join(stateDir, "messages.sqlite")) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    closeSync(openSync(path, "a", 0o600))
    chmodSync(path, 0o600)
    this.db = new Database(path, { create: true })
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT PRIMARY KEY,
        "from" TEXT NOT NULL,
        "to" TEXT NOT NULL,
        text TEXT NOT NULL,
        reply_to TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS message_replies ON messages(reply_to, status);
      CREATE TABLE IF NOT EXISTS waits (message_id TEXT PRIMARY KEY, until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS answers (message_id TEXT PRIMARY KEY, reply_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS launches (
        launch_id TEXT PRIMARY KEY,
        request_key TEXT UNIQUE,
        parent TEXT NOT NULL,
        child TEXT,
        agent TEXT NOT NULL,
        profile TEXT NOT NULL,
        cwd TEXT NOT NULL,
        mux TEXT NOT NULL,
        pane_id TEXT NOT NULL,
        location TEXT NOT NULL,
        message_id TEXT,
        state TEXT NOT NULL,
        result TEXT,
        nudged INTEGER NOT NULL DEFAULT 0,
        claimed_at INTEGER,
        capped INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS launch_parents ON launches(parent);
      CREATE TABLE IF NOT EXISTS requests (
        message_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        claimed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS servers (
        address TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        seen_at INTEGER NOT NULL
      );
    `)
    // Stores created before launches recorded their result
    for (const column of [
      "result TEXT",
      "nudged INTEGER NOT NULL DEFAULT 0",
      "claimed_at INTEGER",
      "capped INTEGER NOT NULL DEFAULT 1",
    ])
      try {
        this.db.exec(`ALTER TABLE launches ADD COLUMN ${column}`)
      } catch {}
  }

  close() {
    this.db.close()
  }

  /** The launch prompt participates in the same reply protocol as send_message. A launch whose
   * caller will wait for the result registers that wait until `waitUntil` before the window
   * opens, as `send` does for `waitMs`. */
  launchMessage(id: string, from: string, to: string, text: string, waitUntil?: number) {
    this.db.transaction(() => {
      this.db
        .query(
          'INSERT INTO messages (message_id, "from", "to", text, reply_to, status, created_at) VALUES (?, ?, ?, ?, NULL, \'pending\', ?)',
        )
        .run(id, from, to, text, Date.now())
      if (waitUntil !== undefined)
        this.db.query("INSERT INTO waits (message_id, until) VALUES (?, ?)").run(id, waitUntil)
    })()
  }

  /** Whether a wait for a reply to `id` is running. */
  waited(id: string, now = Date.now()) {
    return (
      this.db.query("SELECT 1 FROM waits WHERE message_id = ? AND until > ?").get(id, now) !== null
    )
  }

  /** Ends a wait for `id` that runs no later than `until`; a longer wait keeps it. */
  endWait(id: string, until: number) {
    this.db.query("DELETE FROM waits WHERE message_id = ? AND until <= ?").run(id, until)
  }

  launchStatus(id: string, status: "delivered" | "failed") {
    this.db.query("UPDATE messages SET status = ? WHERE message_id = ?").run(status, id)
  }

  recordLaunch(launch: Omit<Launch, "created_at" | "result" | "nudged" | "claimed_at">) {
    // A capped child may run, or be resumed, for longer, and its record is what holds it
    this.db
      .query("DELETE FROM launches WHERE created_at < ? AND capped = 0")
      .run(Date.now() - RETENTION_MS)
    this.db
      .query(
        `INSERT INTO launches (launch_id, request_key, parent, child, agent, profile, cwd, mux,
           pane_id, location, message_id, state, capped, created_at)
         VALUES ($launch_id, $request_key, $parent, $child, $agent, $profile, $cwd, $mux,
           $pane_id, $location, $message_id, $state, $capped, $created_at)`,
      )
      .run(
        Object.fromEntries(
          Object.entries({ ...launch, created_at: Date.now() }).map(([k, v]) => [`$${k}`, v]),
        ),
      )
  }

  /** Records where a launch's window opened, once it has. */
  launchOpened(id: string, paneId: string, location: string) {
    const opened = this.db
      .query(
        "UPDATE launches SET state = 'open', pane_id = ?, location = ? WHERE launch_id = ? AND state = 'opening'",
      )
      .run(paneId, location, id)
    if (opened.changes !== 1) throw new Error(`Launch ${id} is not opening`)
  }

  /** Forgets a launch whose window never opened, so its request_id can be retried. */
  dropLaunch(id: string) {
    this.db.query("DELETE FROM launches WHERE launch_id = ? AND state = 'opening'").run(id)
  }

  launchFor(requestKey: string) {
    return this.db
      .query<Launch, [string]>("SELECT * FROM launches WHERE request_key = ?")
      .get(requestKey)
  }

  launchIdentity(id: string) {
    return this.db
      .query<Pick<Launch, "state" | "child">, [string]>(
        "SELECT state, child FROM launches WHERE launch_id = ?",
      )
      .get(id)
  }

  /** A launch still `opening` has no pane on record to judge, so it keeps that state. */
  launchUpdate(id: string, state: Exclude<Launch["state"], "opening">, child?: string) {
    this.db
      .query(
        "UPDATE launches SET state = ?, child = coalesce(?, child) WHERE launch_id = ? AND state != 'opening'",
      )
      .run(state, child ?? null, id)
  }

  /** Moves a launch's result from one state to the next; false when another writer got there. */
  launchResult(id: string, from: Launch["result"], to: NonNullable<Launch["result"]>) {
    return (
      this.db
        .query("UPDATE launches SET result = ? WHERE launch_id = ? AND result IS ?")
        .run(to, id, from).changes === 1
    )
  }

  /** Takes the right to report a launch's result. A stale claim belonged to a server that died
   * before finishing, so the report is at least once, never lost. */
  claimLaunch(id: string, now = Date.now()) {
    return (
      this.db
        .query(
          `UPDATE launches SET result = 'claimed', claimed_at = ?1 WHERE launch_id = ?2
           AND (result IS NULL OR (result = 'claimed' AND claimed_at < ?1 - ?3))`,
        )
        .run(now, id, STALE_CLAIM_MS).changes === 1
    )
  }

  /** Marks the parent as told that this child is stuck; false when it already was, or when the
   * result has been claimed, reported or replied, so the notice would already be stale. */
  launchNudged(id: string) {
    return (
      this.db
        .query(
          `UPDATE launches SET nudged = 1 WHERE launch_id = ? AND nudged = 0 AND result IS NULL
           AND NOT EXISTS (SELECT 1 FROM messages WHERE "from" = launches.child
             AND "to" = launches.parent AND reply_to = launches.message_id
             AND status IN ('offered', 'delivered', 'uncertain'))`,
        )
        .run(id).changes === 1
    )
  }

  /** Whether `from` is in a wait for a reply from `to`, to a launch or a question. */
  awaiting(from: string, to: string, now = Date.now()) {
    return (
      this.db
        .query(
          `SELECT 1 FROM waits JOIN messages USING (message_id)
           WHERE messages."from" = ? AND messages."to" = ? AND waits.until > ?`,
        )
        .get(from, to, now) !== null
    )
  }

  /** A caller's launches, newest first, with whether each one's result reached its caller: a
   * reply to its launch message, or a result Senu reported, which may have gone as the reply to
   * a waited request or been sent already. */
  launchesBy(parent: string) {
    return this.db
      .query<Launch & { replied: number }, [string]>(
        `SELECT launches.*, (COALESCE(launches.result, '') IN ('replied', 'reported') OR EXISTS (
           SELECT 1 FROM messages WHERE "from" = launches.child AND "to" = launches.parent
           AND reply_to = launches.message_id AND status IN ('delivered', 'uncertain')
         ) OR EXISTS (
           SELECT 1 FROM answers x JOIN messages a ON a.message_id = x.reply_id
           WHERE x.message_id = launches.message_id AND a.status IN ('delivered', 'uncertain')
         )) AS replied
         FROM launches WHERE parent = ? ORDER BY rowid DESC`,
      )
      .all(parent)
  }

  /** The launch that started `child`, newest first, so a child can reply without an address. */
  launchOf(child: string) {
    return (
      this.db
        .query<Launch, [string]>(
          "SELECT * FROM launches WHERE child = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(child) ?? undefined
    )
  }

  /** The launch whose window is `paneId`, for a session whose address it never learned: an
   * embedded Codex before its thread was found, or one opened before a restart. Whatever runs in
   * that pane is taken for it, so a capped child is held to its parent even then; a pane whose
   * launch was seen exiting has moved on. */
  launchIn(mux: string, paneId: string, profile: string) {
    return (
      this.db
        .query<Launch, [string, string, string]>(
          `SELECT * FROM launches WHERE child IS NULL AND mux = ? AND pane_id = ? AND profile = ?
           AND state NOT IN ('opening', 'exited') ORDER BY created_at DESC LIMIT 1`,
        )
        .get(mux, paneId, profile) ?? undefined
    )
  }

  /** Marks a message an agent sent as a request: the turn it starts ends with its reply. */
  recordRequest(messageId: string) {
    this.db
      .query("INSERT OR IGNORE INTO requests (message_id, state) VALUES (?, 'open')")
      .run(messageId)
  }

  /** `from`'s open requests that were delivered, or may have been, and have no reply yet, oldest
   * first. */
  openRequests(from: string, since: number) {
    return this.db
      .query<{ message_id: string; to: string; created_at: number }, [string, number, number]>(
        `SELECT m.message_id, m."to", m.created_at FROM requests r
         JOIN messages m ON m.message_id = r.message_id
         WHERE m."from" = ? AND m.created_at >= ? AND m.status IN ('delivered', 'uncertain')
           AND (r.state = 'open' OR (r.state = 'claimed' AND r.claimed_at < ?))
           AND NOT EXISTS (SELECT 1 FROM messages a WHERE a.reply_to = m.message_id
             AND a."from" = m."to" AND a.status != 'failed')
           AND NOT EXISTS (
             SELECT 1 FROM answers x JOIN messages a ON a.message_id = x.reply_id
             WHERE x.message_id = m.message_id AND a.status != 'failed'
           )
         ORDER BY m.created_at`,
      )
      .all(from, since, Date.now() - STALE_CLAIM_MS)
  }

  /** Claims every request in a turn together, so two servers never both send its reply. Stale claims are
   * taken over as a launch's are. */
  claimRequests(messageIds: string[], now = Date.now()) {
    return (
      this.db
        .query(
          `WITH eligible AS MATERIALIZED (
             SELECT message_id FROM requests WHERE message_id IN (SELECT value FROM json_each(?2))
               AND (state = 'open' OR (state = 'claimed' AND claimed_at < ?1 - ?3))
           )
           UPDATE requests SET state = 'claimed', claimed_at = ?1
           WHERE message_id IN (SELECT message_id FROM eligible)
             AND (SELECT count(*) FROM eligible) = json_array_length(?2)`,
        )
        .run(now, JSON.stringify(messageIds), STALE_CLAIM_MS).changes === messageIds.length
    )
  }

  closeRequest(messageId: string, state: "replied" | "failed") {
    this.db.query("UPDATE requests SET state = ? WHERE message_id = ?").run(state, messageId)
  }

  /** Records the Senu version serving a session, for its peers' list_agents. */
  announce(address: string, version: string) {
    this.db.query("DELETE FROM servers WHERE seen_at < ?").run(Date.now() - RETENTION_MS)
    this.db
      .query(
        `INSERT INTO servers (address, version, seen_at) VALUES (?, ?, ?)
         ON CONFLICT (address) DO UPDATE SET version = excluded.version, seen_at = excluded.seen_at`,
      )
      .run(address, version, Date.now())
  }

  versions(): Map<string, string> {
    return new Map(
      this.db
        .query<{ address: string; version: string }, []>("SELECT address, version FROM servers")
        .all()
        .map((s) => [s.address, s.version]),
    )
  }

  private get(id: string) {
    return this.db.query<Message, [string]>("SELECT * FROM messages WHERE message_id = ?").get(id)
  }

  sent(id: string, from: string, profiles: string[]) {
    const message = this.get(id)
    if (
      !message ||
      message.from !== from ||
      !profiles.some((profile) => message.to.startsWith(`${profile}:`))
    )
      throw new Error("Message not found in the caller's allowed conversations")
    if (message.status === "failed") throw new Error("Message delivery failed")
    return message
  }

  /** Throws unless `replyTo` is a message `to` sent `from`. */
  checkReply(from: string, to: string, replyTo: string) {
    const original = this.get(replyTo)
    if (!original || original.from !== to || original.to !== from || original.status === "failed")
      throw new Error("Reply target not found in this conversation")
  }

  /** A message to a peer that is waiting on its sender is offered to that wait, as the reply to
   * the awaited message whether or not `replyTo` names it, and delivered as a new turn only if
   * the wait ends without claiming it. `waitMs` starts the sender's own wait before delivery, so
   * no reply can arrive ahead of it; such a message is a question, so without `replyTo` it
   * answers no wait. Neither does a `note`, a launched session's progress note to its parent. */
  async send(
    from: string,
    to: string,
    text: string,
    replyTo: string | undefined,
    deliver: (id: string) => Promise<string>,
    {
      claimWindowMs = CLAIM_WINDOW_MS,
      waitMs,
      note = false,
      alsoAnswers = [],
    }: {
      claimWindowMs?: number
      waitMs?: number | undefined
      note?: boolean
      alsoAnswers?: string[]
    } = {},
  ) {
    if (replyTo !== undefined) this.checkReply(from, to, replyTo)
    for (const answer of alsoAnswers) this.checkReply(from, to, answer)
    const id = crypto.randomUUID()
    const awaited = this.db
      .transaction(() => {
        const now = Date.now()
        this.db.query("DELETE FROM messages WHERE created_at < ?").run(now - RETENTION_MS)
        this.db.exec(`
          DELETE FROM answers WHERE message_id NOT IN (SELECT message_id FROM messages);
          DELETE FROM requests WHERE message_id NOT IN (SELECT message_id FROM messages);
        `)
        const awaitedByPeer =
          waitMs === undefined && !note
            ? this.db
                .query<{ message_id: string }, [string, string, number]>(
                  `SELECT waits.message_id FROM waits JOIN messages USING (message_id)
                   WHERE messages."from" = ? AND messages."to" = ? AND waits.until > ?
                   AND waits.message_id NOT IN (SELECT message_id FROM answers)
                   ORDER BY messages.rowid DESC LIMIT 1`,
                )
                .get(to, from, now)?.message_id
            : undefined
        const waiting =
          replyTo === undefined
            ? awaitedByPeer !== undefined
            : this.db
                .query("SELECT 1 FROM waits WHERE message_id = ? AND until > ?")
                .get(replyTo, now) !== null
        this.db
          .query(
            'INSERT INTO messages (message_id, "from", "to", text, reply_to, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            id,
            from,
            to,
            text,
            replyTo ?? awaitedByPeer ?? null,
            waiting ? "offered" : "pending",
            now,
          )
        for (const answer of alsoAnswers) this.pinAnswer(answer, id)
        if (waitMs !== undefined)
          this.db.query("INSERT INTO waits (message_id, until) VALUES (?, ?)").run(id, now + waitMs)
        return waiting
      })
      .immediate()
    if (awaited) {
      const claimed = { message_id: id, delivery: "returned to the waiting sender" }
      try {
        for (const until = Date.now() + claimWindowMs; Date.now() < until; await setTimeout(20))
          if (this.get(id)?.status === "delivered") return claimed
        const withdrawn = this.db
          .query(
            "UPDATE messages SET status = 'pending' WHERE message_id = ? AND status = 'offered'",
          )
          .run(id).changes
        if (!withdrawn) return claimed
      } catch {
        return {
          message_id: id,
          delivery: "Senu could not confirm whether the waiting sender took the reply",
          uncertain: true,
        }
      }
    }
    let delivery: string
    let uncertain = false
    try {
      delivery = await deliver(id)
    } catch (error) {
      if (error instanceof DeliveryUncertainError) {
        delivery = error.message
        uncertain = true
      } else {
        this.db.query("UPDATE messages SET status = 'failed' WHERE message_id = ?").run(id)
        this.db.query("DELETE FROM waits WHERE message_id = ?").run(id)
        throw new Error(
          `Not delivered: ${error instanceof Error ? error.message : String(error)}`,
          {
            cause: error,
          },
        )
      }
    }
    try {
      this.db
        .query("UPDATE messages SET status = ? WHERE message_id = ?")
        .run(uncertain ? "uncertain" : "delivered", id)
    } catch {
      return {
        message_id: id,
        delivery: `${delivery}. Senu could not save the delivery status`,
        ...(uncertain ? { uncertain: true } : {}),
        warning: "The message may already be in the recipient's session. Do not resend.",
      }
    }
    return { message_id: id, delivery, ...(uncertain ? { uncertain: true } : {}) }
  }

  async waitForReply(
    id: string,
    from: string,
    profiles: string[],
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
      throw new Error("timeout_ms must be between 1 and 60000")
    this.sent(id, from, profiles)
    const until = Date.now() + timeoutMs
    const stopWaiting = () => this.endWait(id, until)
    this.db.query("DELETE FROM waits WHERE until <= ?").run(Date.now())
    this.db
      .query(
        `INSERT INTO waits (message_id, until) VALUES (?, ?)
         ON CONFLICT (message_id) DO UPDATE SET until = max(until, excluded.until)`,
      )
      .run(id, until)
    try {
      while (true) {
        signal?.throwIfAborted()
        const message = this.sent(id, from, profiles)
        const timedOut = Date.now() >= until
        if (timedOut) stopWaiting()
        const reply = ["delivered", "uncertain"].includes(message.status)
          ? this.replyOrFirstOffered(message)
          : null
        if (reply)
          return {
            message_id: id,
            timed_out: false,
            reply: { message_id: reply.message_id, from: reply.from, text: reply.text },
          }
        if (timedOut) return { message_id: id, timed_out: true, reply: null }
        await setTimeout(Math.min(100, until - Date.now()), undefined, { signal })
      }
    } finally {
      stopWaiting()
    }
  }

  private replyOrFirstOffered(message: Message) {
    return this.db
      .transaction(() => {
        const reply = this.reply(message)
        if (reply) return reply
        this.db
          .query(
            `UPDATE messages SET status = 'delivered' WHERE message_id = (
               SELECT message_id FROM messages WHERE reply_to = ? AND "from" = ? AND "to" = ?
               AND status = 'offered' ORDER BY rowid LIMIT 1)`,
          )
          .run(message.message_id, message.to, message.from)
        return this.reply(message)
      })
      .immediate()
  }

  reply(message: Message) {
    const answer = () =>
      this.db
        .query<Message, [string]>(
          `SELECT messages.* FROM answers JOIN messages ON messages.message_id = answers.reply_id
           WHERE answers.message_id = ? AND messages.status IN ('delivered', 'uncertain')`,
        )
        .get(message.message_id)
    const pinned = answer()
    if (pinned) return pinned
    const first = this.db
      .query<{ message_id: string }, [string, string, string]>(
        `SELECT message_id FROM messages WHERE reply_to = ? AND "from" = ? AND "to" = ?
         AND status IN ('delivered', 'uncertain') ORDER BY rowid LIMIT 1`,
      )
      .get(message.message_id, message.to, message.from)
    if (!first) return null
    this.pinAnswer(message.message_id, first.message_id)
    return answer()
  }

  private pinAnswer(messageId: string, replyId: string) {
    this.db
      .query(
        `INSERT INTO answers (message_id, reply_id) VALUES (?, ?)
         ON CONFLICT (message_id) DO UPDATE SET reply_id = excluded.reply_id
         WHERE NOT EXISTS (SELECT 1 FROM messages
           WHERE message_id = answers.reply_id AND status != 'failed')
         OR (EXISTS (SELECT 1 FROM messages
               WHERE message_id = answers.reply_id AND status IN ('pending', 'offered'))
           AND EXISTS (SELECT 1 FROM messages
               WHERE message_id = excluded.reply_id AND status IN ('delivered', 'uncertain')))`,
      )
      .run(messageId, replyId)
  }
}
