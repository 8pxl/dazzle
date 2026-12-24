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

/** Messages waiting for `who` that they haven't seen, counted by channel. This is the footer. */
export function waiting(db: Database, who: string): { channel: string; n: number }[] {
  return db
    .query(
      `SELECT m.channel, count(DISTINCT m.id) AS n FROM wakes w JOIN messages m ON m.id = w.source_msg
       WHERE w.agent = ? AND w.status = 'pending' AND w.due_at <= ? GROUP BY m.channel ORDER BY m.channel`,
    )
    .all(who, now()) as { channel: string; n: number }[];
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
