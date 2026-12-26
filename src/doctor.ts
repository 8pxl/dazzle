// `dazzle doctor`: is this dazzle in working order? Each check reports ok, a warning or a problem.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { type Agent } from "./agents";
import { hasFts5, SCHEMA_VERSION } from "./db";
import { paths } from "./dir";
import { agentConf, type Formula, parseFormula } from "./formula";
import { serviceState } from "./service";
import { goalState } from "./setup";
import { supervisorPid } from "./supervisor";

export type Check = { check: string; level: "ok" | "warn" | "fail"; detail: string };

export function doctor(db: Database, dir: string, f: Formula): Check[] {
  const p = paths(dir), out: Check[] = [];
  const add = (check: string, level: Check["level"], detail: string) => out.push({ check, level, detail });

  const pid = supervisorPid(dir);
  const paused = existsSync(p.paused);
  add("supervisor", pid ? "ok" : "warn", pid ? `running (pid ${pid})${paused ? ", paused: nothing wakes until `dazzle resume`" : ""}` : "not running, so nothing wakes. Start it with `dazzle up --daemon` or `dazzle install`");

  // Runs marked running whose process is gone. A live supervisor clears these within a tick.
  const orphans = (db.query("SELECT id, agent, pid FROM runs WHERE status = 'running' ORDER BY id").all() as { id: number; agent: string; pid: number | null }[]).filter((r) => {
    try {
      return !r.pid || (process.kill(r.pid, 0), false);
    } catch {
      return true;
    }
  });
  if (orphans.length) add("runs", pid ? "ok" : "warn", `${orphans.length} ended with no supervisor watching (${orphans.map((r) => `${r.agent} run ${r.id}`).join(", ")}). The next \`dazzle up\` records how they ended`);
  else add("runs", "ok", "none orphaned");

  const svc = serviceState(dir, f.name);
  add("service", svc === "stale" ? "fail" : "ok", svc === "none" ? "not installed. `dazzle install` keeps the supervisor running across reboots" : svc === "current" ? "installed and pointing at this folder" : "installed, but for a different folder or build. Run `dazzle install` again");

  const { user_version: v } = db.query("PRAGMA user_version").get() as { user_version: number };
  add("schema", v === SCHEMA_VERSION ? "ok" : "fail", v === SCHEMA_VERSION ? `version ${v}` : `the board is at version ${v} and this dazzle expects ${SCHEMA_VERSION}. Use a newer dazzle`);
  const { v: sqlite } = db.query("SELECT sqlite_version() AS v").get() as { v: string };
  const fts = hasFts5(db);
  add("search", fts ? "ok" : "warn", fts ? `SQLite ${sqlite} has FTS5` : `SQLite ${sqlite} has no FTS5, so \`dazzle read --search\` can't run. On macOS Bun uses the system's SQLite`);

  try {
    const same = JSON.stringify(parseFormula(readFileSync(p.formula, "utf8"))) === JSON.stringify(f);
    add("formula", same ? "ok" : "warn", same ? "dazzle.toml is applied" : "dazzle.toml has edits that aren't applied. Run `dazzle apply`");
  } catch (e) {
    add("formula", "fail", (e as Error).message);
  }
  const g = goalState(db, dir);
  add("goal", g.record === null || g.changed ? "warn" : "ok", g.record === null ? "not set yet. The first `dazzle up` records GOAL.md as the goal" : g.changed ? "GOAL.md differs from the accepted goal. Run `dazzle goal accept` to make it the goal" : "GOAL.md is the accepted goal");

  // Every harness an active agent uses must be runnable.
  const need = new Map<string, string[]>();
  for (const a of db.query("SELECT * FROM agents WHERE status = 'active'").all() as Agent[]) {
    const c = agentConf(f, a);
    const bin = c.harness === "claude-code" ? "claude" : c.harness === "codex" ? "codex" : (c.command ?? "").trim().split(/\s+/)[0] || "(no command set)";
    need.set(bin, [...(need.get(bin) ?? []), a.name]);
  }
  for (const [bin, who] of need) {
    const found = Bun.which(bin) ?? (existsSync(bin) ? bin : null);
    add(`harness ${bin}`, found ? "ok" : "fail", found ? `${found} (${who.join(", ")})` : `not found on PATH, and ${who.join(", ")} ${who.length === 1 ? "needs" : "need"} it`);
  }

  const mb = (n: number) => `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;
  const used = Number(Bun.spawnSync(["du", "-sk", p.state]).stdout.toString().split(/\s/)[0]) * 1024;
  const fs = statfsSync(p.state);
  const free = fs.bavail * fs.bsize;
  add("disk", free < 500e6 ? "warn" : "ok", `state/ uses ${mb(used)}; ${mb(free)} free`);
  return out;
}
