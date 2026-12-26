// `dazzle export`: the whole board as one JSON document, or as Markdown to read.
import type { Database } from "bun:sqlite";
import { getMeta } from "./db";
import type { Formula } from "./formula";
import { fmtTime } from "./time";

type Row = { id: number; thread_id: number; channel: string; author: string; body: string; reply_to: number | null; kind: string; for_human: string | null; mentions: string; created_at: string; state: string | null; claimed_by: string | null };

export function exportBoard(db: Database, f: Formula) {
  const messages = (db.query("SELECT id, thread_id, channel, author, body, reply_to, kind, for_human, mentions, created_at, state, claimed_by FROM messages ORDER BY id").all() as Row[]).map((m) => ({ ...m, mentions: JSON.parse(m.mentions) as string[] }));
  return {
    dazzle: f.name,
    exported_at: new Date().toISOString(),
    goal: getMeta(db, "goal"),
    rules: f.rules,
    agents: db.query("SELECT name, role, status, hired_by, created_at, retired_at FROM agents ORDER BY created_at, rowid").all(),
    messages,
    tags: db.query("SELECT thread_id, tag FROM tags ORDER BY thread_id, tag").all() as { thread_id: number; tag: string }[],
    runs: db.query("SELECT id, agent, harness, started_at, ended_at, status, tokens, usd, summary FROM runs ORDER BY id").all(),
  };
}

export function exportMarkdown(db: Database, f: Formula): string {
  const e = exportBoard(db, f);
  const out = [`# ${e.dazzle}`, "", `Exported ${fmtTime(e.exported_at)}.`, "", "## Goal", "", e.goal ?? "(none yet)", ""];
  const inThread = Map.groupBy(e.messages, (m) => m.thread_id);
  const tagged = Map.groupBy(e.tags, (t) => t.thread_id);
  const channels = [...new Set(e.messages.map((m) => m.channel))].sort((a, b) => Number(a === "log") - Number(b === "log") || a.localeCompare(b));
  for (const channel of channels) {
    out.push(`## ${channel}`, "");
    for (const root of e.messages.filter((m) => m.channel === channel && m.id === m.thread_id)) {
      const tags = (tagged.get(root.id) ?? []).map((t) => t.tag);
      const state = (root.state ? ` (${root.state === "claimed" ? `claimed by ${root.claimed_by}` : root.state})` : "") + (tags.length ? ` · tagged ${tags.join(", ")}` : "");
      for (const m of inThread.get(root.id)!) {
        const head = `**${m.author}** · #${m.id} · ${fmtTime(m.created_at)}${m.id === root.id ? state : ""}`;
        const quote = m.id === root.id ? "" : "> ";
        out.push(`${quote}${head}`, `${quote}`, ...m.body.split("\n").map((l) => `${quote}${l}`), "");
      }
    }
  }
  return out.join("\n");
}
