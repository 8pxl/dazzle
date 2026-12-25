// Who is on the team: identity tokens, the name pool, hire and retire.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import defaultNames from "../assets/names.txt" with { type: "text" };
import { log, team } from "./board";
import { fail, paths, writeAtomic } from "./dir";
import { appliedFormula, HARNESSES, validName } from "./formula";
import { now } from "./time";

export type Agent = {
  name: string;
  role: "lead" | "member";
  persona_path: string | null;
  harness: string | null;
  model: string | null;
  status: "active" | "retired";
  hired_by: string;
  created_at: string;
  retired_at: string | null;
};

export const getAgent = (db: Database, name: string) => db.query("SELECT * FROM agents WHERE name = ?").get(name) as Agent | null;

export type RosterRow = { name: string; role: string; run: number | null; started_at: string | null; next_wake: string | null; last_summary: string | null; runs: number; usd: number };

/** Every active agent with what it is doing now. `dazzle status` and the web page both read this. */
export function roster(db: Database): RosterRow[] {
  return db
    .query(
      `SELECT a.name, a.role, r.id AS run, r.started_at,
         (SELECT min(due_at) FROM wakes w WHERE w.agent = a.name AND w.status = 'pending') AS next_wake,
         (SELECT summary FROM runs s WHERE s.agent = a.name AND s.summary IS NOT NULL ORDER BY s.id DESC LIMIT 1) AS last_summary,
         (SELECT count(*) FROM runs s WHERE s.agent = a.name) AS runs,
         (SELECT coalesce(sum(usd), 0) FROM runs s WHERE s.agent = a.name) AS usd
       FROM agents a LEFT JOIN runs r ON r.agent = a.name AND r.status = 'running'
       WHERE a.status = 'active' ORDER BY a.role, a.created_at, a.rowid`,
    )
    .all() as RosterRow[];
}

/** An agent's token is derived from a per-dazzle secret, so nothing secret is stored in the board. */
export function token(dir: string, name: string): string {
  const secret = readFileSync(paths(dir).secret, "utf8").trim();
  return new Bun.CryptoHasher("sha256").update(`${secret}:${name}`).digest("hex").slice(0, 32);
}

export function namePool(dir: string): string[] {
  const p = paths(dir).names;
  return (existsSync(p) ? readFileSync(p, "utf8") : defaultNames)
    .split("\n")
    .map((l) => l.trim().toLowerCase())
    .filter((l) => l && !l.startsWith("#"));
}

export function hire(
  db: Database,
  dir: string,
  by: string,
  o: { persona: string; personaPath?: string; name?: string; model?: string; harness?: string; role?: Agent["role"] },
): Agent {
  return db
    .transaction(() => {
      const f = appliedFormula(db);
      const t = team(db);
      if (t.active.size >= f.max_agents) fail(`the dazzle is at its limit of ${f.max_agents} agents. Retire one first, or ask the human to raise max_agents.`);
      if (o.harness && !HARNESSES.includes(o.harness)) fail(`unknown harness "${o.harness}". Use one of: ${HARNESSES.join(", ")}`);
      const free = (n: string) => !t.all.has(n) && n !== f.human;
      const name = o.name?.toLowerCase() ?? namePool(dir).find((n) => validName(n) && free(n)) ?? fail("the name pool is used up. Pass --name, or add names to .dazzle/names.txt.");
      if (!validName(name)) fail(`"${name}" can't be a name: use lowercase letters, digits, - or _, starting with a letter`);
      if (!free(name)) fail(`the name "${name}" is taken. Names are never reused, even after an agent retires.`);

      db.run("INSERT INTO agents (name, role, persona_path, harness, model, hired_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
        name, o.role ?? "member", o.personaPath ?? null, o.harness ?? null, o.model ?? null, by, now(),
      ]);
      // A new agent starts with the existing board marked as read. It can still search all of it.
      db.run("INSERT INTO cursors (agent, channel, last_id) SELECT ?, channel, max(id) FROM messages GROUP BY channel", [name]);
      writeAtomic(paths(dir).persona(name), o.persona);
      mkdirSync(paths(dir).notes(name), { recursive: true });
      log(db, by === "formula" ? `${name} joined${o.role === "lead" ? " as lead" : ""} (from the formula)` : `${by} hired ${name}`);
      return getAgent(db, name)!;
    })
    .immediate();
}

export function retire(db: Database, dir: string, by: string, name: string, why: string): void {
  const run = db.transaction(() => {
    const a = getAgent(db, name) ?? fail(`no agent named "${name}"`);
    if (a.status === "retired") fail(`${name} is already retired`);
    if (a.role === "lead") fail("the lead can't be retired");
    const t = now();
    db.run("UPDATE agents SET status = 'retired', retired_at = ? WHERE name = ?", [t, name]);
    // Release its claims, including on threads archived while claimed.
    db.run("UPDATE messages SET state = 'open', claimed_by = NULL, state_by = ?, state_at = ? WHERE claimed_by = ? AND state = 'claimed'", [by, t, name]);
    db.run("UPDATE messages SET prev_state = 'open', claimed_by = NULL WHERE claimed_by = ?", [name]);
    db.run("DELETE FROM wakes WHERE agent = ? AND status = 'pending'", [name]);
    const run = db.query("SELECT id, pid FROM runs WHERE agent = ? AND status = 'running'").get(name) as { id: number; pid: number | null } | null;
    db.run("UPDATE runs SET status = 'killed', ended_at = ? WHERE agent = ? AND status = 'running'", [t, name]);
    log(db, `${by} retired ${name}: ${why}`);
    return run;
  }).immediate();
  if (!run) return;
  if (run.pid) killGroup(run.pid);
  dropFifos(dir, name, run.id);
}

/**
 * Make an agent's next run start in a new session, the way `dazzle sleep --fresh` does: by marking its
 * latest run, even one still going. False if it has never run, since its first run is new anyway.
 */
export function freshStart(db: Database, by: string, name: string, why: string): boolean {
  return db
    .transaction(() => {
      const a = getAgent(db, name) ?? fail(`no agent named "${name}"`);
      if (a.status === "retired") fail(`${name} is retired`);
      const last = db.query("SELECT id FROM runs WHERE agent = ? ORDER BY id DESC LIMIT 1").get(name) as { id: number } | null;
      if (!last) return false;
      db.run("UPDATE runs SET fresh = 1, fresh_reason = ? WHERE id = ?", [why, last.id]);
      log(db, `${by} cleared ${name}'s session: its next run starts in a new one. Why: ${why}`);
      return true;
    })
    .immediate();
}

/** Runs are process-group leaders, so this stops the harness and everything it started. */
export function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGTERM");
  } catch {}
}

/** Remove what a live run's shell leaves if it is killed before it could do so itself. */
export function dropFifos(dir: string, agent: string, run: number): void {
  for (const ext of ["fifo", "fifo.in", "fifo.out"]) rmSync(paths(dir).run(agent, run, ext), { force: true });
}

/**
 * Where an agent works. `worktree` gives it its own git worktree on branch dazzle/<name>, or the
 * project root if the project isn't a git repo. `shared` is the project root. `private` is a scratch folder.
 */
export function workspace(dir: string, name: string, mode: string, create = false): string {
  const root = dirname(dir), ws = paths(dir).workspace(name);
  if (mode === "shared") return root;
  if (existsSync(ws)) return ws;
  if (mode === "worktree") {
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", root, ...args], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
    if (!git("rev-parse", "--verify", "HEAD")) return root;
    if (create) mkdirSync(dirname(ws), { recursive: true });
    if (create && !git("worktree", "add", "-b", `dazzle/${name}`, ws) && !git("worktree", "add", ws, `dazzle/${name}`)) return root;
    return create ? ws : root;
  }
  if (create) mkdirSync(ws, { recursive: true });
  return create ? ws : root;
}
