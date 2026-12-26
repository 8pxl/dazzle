// A readable view of one run: what the agent was told, then everything it thought, ran and saw.
import type { Database } from "bun:sqlite";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { ADAPTERS } from "./adapters";
import { fail, paths } from "./dir";
import { fmtTime } from "./time";

export type Run = {
  id: number; agent: string; pid: number | null; harness: string; session_id: string | null;
  started_at: string; ended_at: string | null; status: string; tokens: number | null; usd: number | null;
  exit_code: number | null; summary: string | null; slept_at: string | null; fresh: number;
  context: number | null; fresh_reason: string | null;
};

/** What a transcript shows for one line of the run's log, if anything. */
const reader = (run: Run) => {
  const { parse } = ADAPTERS[run.harness] ?? ADAPTERS.command!;
  return (line: string) => parse(line)?.text;
};

/** `target` is a run ID, or an agent's name for its latest run. `tail` keeps only the last lines of the output. */
export function transcript(db: Database, dir: string, target: string, tail?: number): { run: Run; prompt: string; lines: string[]; omitted?: number } {
  const run = (/^\d+$/.test(target)
    ? db.query("SELECT * FROM runs WHERE id = ?").get(Number(target))
    : db.query("SELECT * FROM runs WHERE agent = ? ORDER BY id DESC LIMIT 1").get(target.replace(/^@/, ""))) as Run | null;
  if (!run) fail(/^\d+$/.test(target) ? `no run with ID ${target}` : `${target} has no runs yet`);
  const file = (ext: string) => {
    const p = paths(dir).run(run!.agent, run!.id, ext);
    return existsSync(p) ? readFileSync(p, "utf8") : "";
  };
  const lines = file("jsonl").split("\n").map(reader(run!)).filter((t): t is string => !!t);
  const t = { run: run!, prompt: file("prompt"), lines };
  return tail ? { ...t, lines: lines.slice(-tail), omitted: Math.max(lines.length - tail, 0) } : t;
}

/** How far a log has been read: `at` is the start of its unfinished line, `mark` the bytes just before it. `id` is new each time a log is read from the start. */
type Read = { id: string; at: number; mark: Buffer; count: number; last: string[] };
const KEEP = 300, MARK = 256, LOGS = 8;
const reads = new Map<string, Read>(); // by file, the one asked for longest ago first

/**
 * A run and the last lines of its output, at most KEEP, for a page that asks again every 2 seconds:
 * the same as `transcript` gives, but only what the log gained since the last time is read. If the
 * bytes before that point are not the ones seen then, it is another log, and is read from the start.
 * Remembers the last KEEP lines of the LOGS logs asked for most recently, and nothing else.
 *
 * Each answer carries `have`, which names the reading and the finished lines the page then holds. Sent
 * back with the next question, it gets only the lines after those, and `from`, how many finished lines
 * came before them. Any doubt (another reading, or fewer lines left out than before) gets every line and no `from`.
 */
export function follow(db: Database, dir: string, id: number, tail: number, have?: string | null): { run: Run; lines: string[]; omitted: number; have?: string; from?: number } {
  const run = (db.query("SELECT * FROM runs WHERE id = ?").get(id) as Run | null) ?? fail(`no run with ID ${id}`);
  const file = paths(dir).run(run.agent, run.id, "jsonl"), text = reader(run);
  if (!existsSync(file)) return { run, lines: [], omitted: 0 };
  const fd = openSync(file, "r");
  try {
    const from = (at: number) => {
      const b = Buffer.alloc(Math.max(fstatSync(fd).size - at, 0));
      return b.subarray(0, readSync(fd, b, 0, b.length, at));
    };
    let r = reads.get(file), buf = r && from(r.at - r.mark.length);
    if (!r || !buf?.subarray(0, r.mark.length).equals(r.mark)) {
      r = { id: crypto.randomUUID(), at: 0, mark: Buffer.alloc(0), count: 0, last: [] };
      buf = from(0);
    }
    const start = r.mark.length, last = [...r.last];
    let count = r.count, pos = start;
    for (let end; (end = buf.indexOf(10, pos)) >= 0; pos = end + 1) {
      const t = text(buf.toString("utf8", pos, end));
      if (!t) continue;
      count++;
      if (last.push(t) > KEEP) last.shift();
    }
    reads.delete(file);
    reads.set(file, { id: r.id, at: r.at + pos - start, mark: Buffer.from(buf.subarray(Math.max(pos - MARK, 0), pos)), count, last });
    if (reads.size > LOGS) reads.delete(reads.keys().next().value!);
    const half = text(buf.toString("utf8", pos)); // the line still being written counts only for this answer
    const lines = (half ? [...last, half] : last).slice(-tail), omitted = Math.max(count + (half ? 1 : 0) - tail, 0);
    const answer = { run, omitted, have: `${r.id}.${omitted}.${count}` };
    const [reading, left, held] = have?.split(".") ?? [];
    if (reading !== r.id || !(Number(left) <= omitted)) return { ...answer, lines };
    return { ...answer, lines: lines.slice(Math.max(Number(held) - omitted, 0)), from: Number(held) };
  } finally {
    closeSync(fd);
  }
}

export function fmtTranscript(t: ReturnType<typeof transcript>): string {
  const r = t.run;
  const head = [`run ${r.id}`, r.agent, r.status, `started ${fmtTime(r.started_at)}`];
  if (r.ended_at) head.push(`ended ${fmtTime(r.ended_at)}`);
  if (r.usd != null) head.push(`$${r.usd.toFixed(2)}`);
  const omitted = t.omitted ? [`… ${t.omitted} earlier ${t.omitted === 1 ? "line" : "lines"} left out`] : [];
  return [head.join(" · "), r.summary ? `summary: ${r.summary}` : "", "", "── what it was told ──", t.prompt.trim(), "", "── what it did ──", ...omitted, ...t.lines].filter((l, i) => l || i > 1).join("\n");
}
