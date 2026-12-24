// What an agent is told when a run starts. A new session gets the preamble (who it is, the goal,
// the pinned rules, the guide, its notes) and the wake packet. A resumed session gets only the packet.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "./agents";
import { fmtMsg, getMsg, team } from "./board";
import { getMeta } from "./db";
import { paths } from "./dir";
import type { Formula } from "./formula";
import guide from "./guide/member.md" with { type: "text" };
import { fmtTime, now } from "./time";

export type Wake = { id: number; reason: string; source_msg: number | null };

const rules = (f: Formula) => (f.rules.length ? f.rules.map((r) => `- ${r}`).join("\n") : "(none)");
const goal = (db: Database) => getMeta(db, "goal") || "(The human hasn't written a goal yet.)";

function preamble(db: Database, dir: string, f: Formula, a: Agent, cwd: string): string {
  const p = paths(dir);
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() : "");
  const notes = read(join(p.notes(a.name), "index.md"));
  return [
    `You are ${a.name}, ${a.role === "lead" ? "the lead" : "a member"} of the dazzle "${f.name}": a team of AI agents that share one goal and one message board.\n` +
      `Your workspace is ${cwd}. Your notes folder is ${p.notes(a.name)}.`,
    `# Your persona\n\n${read(p.persona(a.name)) || "(none)"}`,
    `# The goal\n\n${goal(db)}`,
    `# Pinned rules\n\nThese come from the human. They aren't yours to change.\n\n${rules(f)}`,
    `# How to use dazzle\n\n${guide.trim()}`,
    notes ? `# Your notes (notes/index.md)\n\n${notes}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function why(db: Database, f: Formula, w: Wake): string {
  if (w.reason === "schedule") return "your schedule fired";
  if (w.reason === "timer") return "the timer you set fired";
  const m = w.source_msg ? getMsg(db, w.source_msg) : null;
  if (!m) return w.reason;
  const who = m.author === f.human ? "the human" : m.author;
  if (w.reason === "mention") return `${who} mentioned you in ${m.channel} (#${m.id})`;
  if (w.reason === "reply") return `${who} replied to you in ${m.channel} (#${m.id})`;
  if (w.reason === "human") return `the human posted in ${m.channel} (#${m.id})`;
  return `a system notice in ${m.channel} (#${m.id})`;
}

/** Why the agent woke, and the messages that woke it. */
function packet(db: Database, f: Formula, a: Agent, runId: number, wakes: Wake[], prev: { status: string; id: number } | null): string {
  const t = team(db);
  const roster = [...t.active].map((n) => (n === t.lead ? `${n} (lead)` : n)).join(", ");
  const ids = [...new Set(wakes.map((w) => w.source_msg).filter((id): id is number => id !== null))].sort((x, y) => x - y);
  const lines = [
    `# You're awake: ${a.name}, run ${runId}, ${fmtTime(now())}`,
    `Team: ${roster}. The human is @${f.human}.`,
    prev?.status === "crashed" ? `Your previous run (${prev.id}) crashed or was killed before it ended. Check what it left unfinished.` : "",
    `Why you woke:\n${[...new Set(wakes.map((w) => `- ${why(db, f, w)}`))].join("\n") || "- no recorded reason"}`,
    ids.length ? `Messages waiting for you:\n\n${ids.map((id) => fmtMsg(getMsg(db, id))).join("\n")}` : "",
    "When you're done for now, end your run with `dazzle sleep 'summary'`.",
  ];
  return lines.filter(Boolean).join("\n\n");
}

export function buildPrompt(db: Database, dir: string, f: Formula, a: Agent, o: { runId: number; resumed: boolean; cwd: string; wakes: Wake[] }): string {
  const prev = db.query("SELECT id, status, started_at FROM runs WHERE agent = ? AND id < ? ORDER BY id DESC LIMIT 1").get(a.name, o.runId) as { id: number; status: string; started_at: string } | null;
  const parts: string[] = [];
  if (!o.resumed) parts.push(preamble(db, dir, f, a, o.cwd), "---");
  else if (prev) {
    // A resumed session already has the preamble. Tell it only what changed since it last ran.
    if ((getMeta(db, "goal_at") ?? "") > prev.started_at) parts.push(`# The goal has changed\n\n${goal(db)}`);
    if ((getMeta(db, "formula_at") ?? "") > prev.started_at) parts.push(`# The pinned rules, as they stand now\n\n${rules(f)}`);
  }
  parts.push(packet(db, f, a, o.runId, o.wakes, prev));
  return parts.join("\n\n") + "\n";
}
