// Shared test setup: throwaway dazzles in a temp directory, and the CLI run as the human or an agent.
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hire, token } from "../src/agents";
import { openDb } from "../src/db";
import { paths } from "../src/dir";
import { apply, init } from "../src/setup";

export const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const made: string[] = [];

// Tests never touch the real registry or home directory.
const home = mkdtempSync(join(tmpdir(), "dazzle-home-"));
made.push(home);
process.env.XDG_CONFIG_HOME = join(home, ".config");
process.env.USER = "kei";
for (const k of ["DAZZLE_DIR", "DAZZLE_AGENT", "DAZZLE_TOKEN", "DAZZLE_RUN"]) delete process.env[k];

export type Dazzle = { root: string; dir: string; db: Database };

/** A fresh dazzle. `toml` replaces the blank template's formula; `agents` are hired by the lead. */
export async function mk(o: { toml?: string; agents?: string[] } = {}): Promise<Dazzle> {
  const root = mkdtempSync(join(tmpdir(), "dazzle-test-"));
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
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
}

export const agentEnv = (dir: string, name: string, run?: number) => ({
  DAZZLE_DIR: dir,
  DAZZLE_AGENT: name,
  DAZZLE_TOKEN: token(dir, name),
  ...(run ? { DAZZLE_RUN: String(run) } : {}),
});

/** Run the CLI. `as` names an agent; without it the call is the human's. */
export async function dz(d: Dazzle, args: string[], o: { as?: string; run?: number; stdin?: string; env?: Record<string, string> } = {}) {
  const proc = Bun.spawn(["bun", CLI, ...args], {
    cwd: d.root,
    env: { ...process.env, DAZZLE_DIR: d.dir, ...(o.as ? agentEnv(d.dir, o.as, o.run) : {}), ...o.env },
    stdin: o.stdin === undefined ? "ignore" : new Blob([o.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code, json: () => JSON.parse(out) };
}

/** An executable script in the dazzle's project root, for fake agents. */
export function script(d: Dazzle, name: string, body: string): string {
  const p = join(d.root, name);
  mkdirSync(d.root, { recursive: true });
  writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return p;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll until `fn` returns something truthy. */
export async function until<T>(fn: () => T | Promise<T>, what: string, ms = 15_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}
