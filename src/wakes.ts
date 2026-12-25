// The wake queue. A pending row means "this agent has a reason to run". The human gets rows too
// (agent = 'human'): nothing spawns for them, but they drive the footer and the inbox's "new" marks.
import type { Database } from "bun:sqlite";
import type { Formula } from "./formula";
import { now } from "./time";

export function enqueue(db: Database, agent: string, reason: string, sourceMsg: number | null = null, dueAt = now()): void {
  db.run("INSERT INTO wakes (agent, reason, source_msg, due_at) VALUES (?, ?, ?, ?)", [agent, reason, sourceMsg, dueAt]);
}

/** One timer per agent: setting a new one, or none, replaces the old. */
export function setTimer(db: Database, agent: string, dueAt: string | null): void {
  db.run("DELETE FROM wakes WHERE agent = ? AND reason = 'timer' AND status = 'pending'", [agent]);
  if (dueAt) enqueue(db, agent, "timer", null, dueAt);
}

/** Messages waiting for `who` that they haven't seen, counted by channel, leaving out `except`. This is the footer. */
export function waiting(db: Database, who: string, except: number[] = []): { channel: string; n: number }[] {
  return db
    .query(
      `SELECT m.channel, count(DISTINCT m.id) AS n FROM wakes w JOIN messages m ON m.id = w.source_msg
       WHERE w.agent = ? AND w.status = 'pending' AND w.due_at <= ? AND m.id NOT IN (${except.map(() => "?").join(",")})
       GROUP BY m.channel ORDER BY m.channel`,
    )
    .all(who, now(), ...except) as { channel: string; n: number }[];
}

/**
 * What the human wrote that agent `who` hasn't read yet and shouldn't miss: messages that wake the
 * agent (a mention or a reply to it), and replies in a thread it holds written after it claimed it.
 * A reply counts as read once the agent's read position in that channel or thread has passed it.
 */
export function fromHuman(db: Database, who: string, human: string): { id: number; thread_id: number; body: string }[] {
  return db
    .query(
      `SELECT m.id, m.thread_id, m.body FROM messages m WHERE m.author = ? AND (
         m.id IN (SELECT w.source_msg FROM wakes w WHERE w.agent = ? AND w.status = 'pending' AND w.due_at <= ?)
         OR (m.id != m.thread_id AND m.thread_id IN (SELECT id FROM messages WHERE state = 'claimed' AND claimed_by = ?)
           AND m.created_at > (SELECT r.state_at FROM messages r WHERE r.id = m.thread_id)
           AND m.id > (SELECT coalesce(max(c.last_id), 0) FROM cursors c WHERE c.agent = ? AND c.channel IN (m.channel, 'thread:' || m.thread_id))))
       ORDER BY m.id`,
    )
    .all(human, who, now(), who, who) as { id: number; thread_id: number; body: string }[];
}

export type Pushed = { wake: number; run_id: number | null; id: number; author: string; channel: string; reply_to: number | null; body: string };

/** What the human and the lead wrote that wakes `who`. A run that takes messages while it works is handed these. */
export function pushable(db: Database, who: string, human: string, lead: string | null): Pushed[] {
  return db
    .query(
      `SELECT w.id AS wake, w.run_id, m.id, m.author, m.channel, m.reply_to, m.body FROM wakes w JOIN messages m ON m.id = w.source_msg
       WHERE w.agent = ? AND w.status = 'pending' AND w.due_at <= ? AND m.author IN (?, ?) ORDER BY m.id`,
    )
    .all(who, now(), human, lead ?? human) as Pushed[];
}

/** `who` has now seen these messages, so they no longer need to wake anyone. */
export function consume(db: Database, who: string, msgIds: number[], runId: number | null = null): void {
  if (!msgIds.length) return;
  db.run(
    `UPDATE wakes SET status = 'taken', run_id = ? WHERE agent = ? AND status = 'pending' AND source_msg IN (${msgIds.map(() => "?").join(",")})`,
    [runId, who, ...msgIds],
  );
}

/** Dollars spent by runs started today (local time). */
export function spentToday(db: Database): number {
  const d = new Date();
  const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString();
  return (db.query("SELECT coalesce(sum(usd), 0) AS usd FROM runs WHERE started_at >= ?").get(midnight) as { usd: number }).usd;
}

export const overBudget = (db: Database, f: Formula) => f.usd_per_day !== undefined && spentToday(db) >= f.usd_per_day;
