// Finding .dazzle/, the paths inside it, and atomic file writes.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** An error meant for the person or agent at the terminal: printed without a stack. */
export class Fail extends Error {}
export const fail = (msg: string): never => {
  throw new Fail(msg);
};

export function findDir(from = process.cwd()): string {
  const env = process.env.DAZZLE_DIR;
  if (env) {
    if (!existsSync(join(env, "dazzle.toml"))) fail(`DAZZLE_DIR=${env} is not a dazzle (no dazzle.toml)`);
    return resolve(env);
  }
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, ".dazzle", "dazzle.toml"))) return join(d, ".dazzle");
    if (dirname(d) === d) return fail("not in a dazzle: no .dazzle/ here or in any parent. Run `dazzle init`.");
  }
}

export const paths = (dir: string) => ({
  formula: join(dir, "dazzle.toml"),
  goal: join(dir, "GOAL.md"),
  names: join(dir, "names.txt"),
  paused: join(dir, "PAUSED"),
  state: join(dir, "state"),
  db: join(dir, "state", "board.db"),
  nudge: join(dir, "state", "nudge"),
  secret: join(dir, "state", "secret"),
  bin: join(dir, "state", "bin"),
  backups: join(dir, "state", "backups"),
  supervisor: join(dir, "state", "supervisor"),
  pid: join(dir, "state", "supervisor", "pid"),
  lock: join(dir, "state", "supervisor", "lock.db"),
  log: join(dir, "state", "supervisor", "supervisor.log"),
  agent: (name: string) => join(dir, "state", "agents", name),
  notes: (name: string) => join(dir, "state", "agents", name, "notes"),
  persona: (name: string) => join(dir, "state", "agents", name, "persona.md"),
  workspace: (name: string) => join(dir, "state", "agents", name, "workspace"),
  checkout: (name: string) => join(dir, "state", "agents", name, "checkout"),
  run: (name: string, id: number, ext: string) => join(dir, "state", "agents", name, "runs", `${id}.${ext}`),
});

/** Write via a temp file and rename, so a reader never sees half a file. */
export function writeAtomic(path: string, data: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, mode === undefined ? undefined : { mode });
  renameSync(tmp, path);
}

/** The argv that runs this same dazzle again: the compiled binary, or `bun cli.ts` in development. */
export function selfArgv(): string[] {
  const script = Bun.main;
  return script.startsWith("/$bunfs/") || !/\.[cm]?[jt]s$/.test(script) ? [process.execPath] : [process.execPath, script];
}

// The registry: a plain list of this machine's dazzle folders, so `dazzle ls` can find them.
// It holds no state. Deleting it is harmless.
const registryFile = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "dazzle", "registry");

/** Every registered dazzle that still exists. Entries whose folder is gone are dropped. */
export function registered(): string[] {
  const file = registryFile();
  const listed = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  const live = [...new Set(listed)].filter((d) => existsSync(join(d, "dazzle.toml")));
  if (live.length !== listed.length) writeAtomic(file, live.map((d) => `${d}\n`).join(""));
  return live;
}

export function register(dir: string): void {
  const all = registered();
  if (!all.includes(dir)) writeAtomic(registryFile(), [...all, dir].map((d) => `${d}\n`).join(""));
}

export const shq =(s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
