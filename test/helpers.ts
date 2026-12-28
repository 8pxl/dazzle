// Shared test setup: throwaway dazzles in a temp directory, and the CLI run as the human or an agent.
import type { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hire, token } from "../src/agents";
import { post } from "../src/board";
import { openDb } from "../src/db";
import { paths } from "../src/dir";
import { apply, init } from "../src/setup";
import type { Run } from "../src/transcript";

export const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const made: string[] = [];

// Ends what this test process leaves, however it ends: also Ctrl-C, a time limit or kill -9, when no afterAll runs.
// Everything a test dazzle starts has its folder in its command line, and the folder has our pid in its name.
const MINE = `dazzle-test-${process.pid}-`;
spawn("/bin/sh", ["-c", `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; for i in 1 2 3 4; do pkill -9 -f "/$1"; sleep 0.5; done; rm -rf "$2/$1"*`, "sh", MINE, tmpdir()], { detached: true, stdio: "ignore" }).unref();

// Tests never touch the real registry or home directory. Every test file in a run shares this home,
// and writing the registry recreates it, so every cleanup() removes it again rather than only the first.
const home = mkdtempSync(join(tmpdir(), "dazzle-home-"));
process.env.XDG_CONFIG_HOME = join(home, ".config");
process.env.USER = "kei";
for (const k of ["DAZZLE_DIR", "DAZZLE_AGENT", "DAZZLE_TOKEN", "DAZZLE_RUN"]) delete process.env[k];

export type Dazzle = { root: string; dir: string; db: Database };

/** A fresh dazzle. `toml` replaces the blank template's formula; `agents` are hired by the lead. */
export async function mk(o: { toml?: string; agents?: string[] } = {}): Promise<Dazzle> {
  const root = mkdtempSync(join(tmpdir(), MINE));
  made.push(root);
  const { dir } = await init(root, {});
  const db = openDb(paths(dir).db);
  if (o.toml) {
    writeFileSync(paths(dir).formula, o.toml);
    apply(db, dir);
  }
  for (const name of o.agents ?? []) hire(db, dir, "quagga", { persona: `You are ${name}.`, name });
  return { root, dir, db };
}

export function cleanup(): void {
  for (const d of [...made.splice(0), home]) rmSync(d, { recursive: true, force: true });
}

export const agentEnv = (dir: string, name: string, run?: number) => ({
  DAZZLE_DIR: dir,
  DAZZLE_AGENT: name,
  DAZZLE_TOKEN: token(dir, name),
  ...(run ? { DAZZLE_RUN: String(run) } : {}),
});

/** Run the CLI. `as` names an agent; without it the call is the human's. */
export async function dz(d: Dazzle, args: string[], o: { as?: string; run?: number; stdin?: string; env?: Record<string, string> } = {}) {
  const proc = Bun.spawn(["bun", `--cwd=${d.root}`, CLI, ...args], {
    cwd: d.root,
    env: { ...process.env, DAZZLE_DIR: d.dir, ...(o.as ? agentEnv(d.dir, o.as, o.run) : {}), ...o.env },
    stdin: o.stdin === undefined ? "ignore" : new Blob([o.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code, json: () => JSON.parse(out) };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- fake agents: shell scripts run through the `command` harness ----

/** Replies "got it" to the first waiting message that isn't itself a reply, then sleeps. */
export const ECHO = `id=$(grep '^#[0-9]' "$1" | grep -v ' · re #' | head -1 | sed 's/^#\\([0-9]*\\).*/\\1/')
if [ -z "$id" ]; then dazzle sleep "nothing to do" >/dev/null; exit 0; fi
dazzle reply "$id" "got it" >/dev/null
dazzle sleep "replied to $id" >/dev/null`;

/** Holds a fake agent until the test calls open(d), so a test needn't guess how long a run takes. */
export const GATE = `until [ -f "$DAZZLE_DIR/go" ]; do sleep 0.05; done`;
export const open = (d: Dazzle) => writeFileSync(join(d.dir, "go"), "");

/** A dazzle whose every agent is the given shell script. `$1` is the prompt file. */
export async function fake(body: string, o: { agents?: string[]; extra?: string; args?: string } = {}): Promise<Dazzle> {
  const d = await mk();
  const sh = join(d.root, "agent.sh");
  writeFileSync(sh, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const toml = `[dazzle]\nname = "t"\nhuman = "kei"\n${o.extra ?? ""}\n[defaults]\nharness = "command"\ncommand = "sh ${sh} {prompt_file} ${o.args ?? ""}"\nworkspace = "shared"\n[[rule]]\ntext = "Never touch the prod database."\n`;
  writeFileSync(paths(d.dir).formula, toml);
  apply(d.db, d.dir);
  for (const name of o.agents ?? ["pike", "zebroid"]) hire(d.db, d.dir, "quagga", { persona: `You are ${name}.`, name });
  return d;
}

const sups: ReturnType<typeof Bun.spawn>[] = [];

/** Start a real supervisor process for a dazzle, ticking fast. */
export function up(d: Dazzle, env: Record<string, string> = {}) {
  const s = Bun.spawn(["bun", `--cwd=${d.root}`, CLI, "up"], { cwd: d.root, env: { ...process.env, DAZZLE_DIR: d.dir, DAZZLE_TICK_MS: "60", ...env }, stdout: "ignore", stderr: "ignore" });
  sups.push(s);
  return s;
}

export async function stopSupervisors(): Promise<void> {
  const all = sups.splice(0);
  for (const s of all) s.kill(); // so that each clears its standbys away
  await Promise.race([Promise.all(all.map((s) => s.exited)), sleep(3000)]);
  for (const s of all) s.kill("SIGKILL");
}

export const runs = (d: Dazzle, agent: string) => d.db.query("SELECT * FROM runs WHERE agent = ? ORDER BY id").all(agent) as Run[];
export const done = (d: Dazzle, agent: string, n = 1): Promise<Run[]> =>
  until(() => (runs(d, agent).filter((r) => r.status !== "running").length >= n ? runs(d, agent) : null), `${agent} to finish ${n} run(s)`);
export const says = (name: string, body: string, d: Dazzle, replyTo?: number) => post(d.db, { name, human: false }, { body, replyTo });
export const promptOf = (d: Dazzle, r: Run) => readFileSync(paths(d.dir).run(r.agent, r.id, "prompt"), "utf8");

/** Poll until `fn` returns something truthy. */
export async function until<T>(fn: () => T | Promise<T>, what: string, ms = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}
