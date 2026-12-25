// A readable view of one run: what the agent was told, then everything it thought, ran and saw.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { ADAPTERS } from "./adapters";
import { fail, paths } from "./dir";
import { fmtTime } from "./time";

export type Run = {
  id: number; agent: string; pid: number | null; harness: string; session_id: string | null;
  started_at: string; ended_at: string | null; status: string; tokens: number | null; usd: number | null;
  exit_code: number | null; summary: string | null; slept_at: string | null; fresh: number;
  context: number | null; fresh_reason: string | null;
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
  const parse = (ADAPTERS[run!.harness] ?? ADAPTERS.command!).parse;
  const lines = file("jsonl").split("\n").map((l) => parse(l)?.text).filter((t): t is string => !!t);
  const t = { run: run!, prompt: file("prompt"), lines };
  return tail ? { ...t, lines: lines.slice(-tail), omitted: Math.max(lines.length - tail, 0) } : t;
}

export function fmtTranscript(t: ReturnType<typeof transcript>): string {
  const r = t.run;
  const head = [`run ${r.id}`, r.agent, r.status, `started ${fmtTime(r.started_at)}`];
  if (r.ended_at) head.push(`ended ${fmtTime(r.ended_at)}`);
  if (r.usd != null) head.push(`$${r.usd.toFixed(2)}`);
  const omitted = t.omitted ? [`… ${t.omitted} earlier ${t.omitted === 1 ? "line" : "lines"} left out`] : [];
  return [head.join(" · "), r.summary ? `summary: ${r.summary}` : "", "", "── what it was told ──", t.prompt.trim(), "", "── what it did ──", ...omitted, ...t.lines].filter((l, i) => l || i > 1).join("\n");
}
