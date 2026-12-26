// Making agents' worktrees in the owner's project: nobody waits for git, and whatever a killed git or
// anything else has left on the disk, nothing of the owner's or an agent's is touched.
import { afterAll, expect, setDefaultTimeout, test as serial } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { paths } from "../src/dir";
import { cleanup, type Dazzle, done, mk, promptOf, runs, says, stopSupervisors, until, up } from "./helpers";

setDefaultTimeout(120_000); // real processes, on a machine that can be busy
const test = serial.concurrent;
afterAll(stopSupervisors);
afterAll(cleanup);

const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");
const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", "-c", "user.name=k", "-c", "user.email=k", ...args], { cwd });
  if (p.exitCode) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
  return p.stdout.toString();
};

/** A dazzle in a git repository, whose agents say where they are, on which branch and with which files. */
async function project(agents: string[], filter?: string): Promise<Dazzle> {
  const d = await mk({
    toml: `[dazzle]\nname = "t"\nhuman = "kei"\nmax_agents = 20\n[defaults]\nharness = "command"\ncommand = "{ echo at $(pwd) on $(git branch --show-current) with $(cat a.txt b.txt); dazzle sleep ok; }"\n[lead]\nworkspace = "shared"\n`,
    agents,
  });
  git(d.root, "init", "-q");
  if (filter) writeFileSync(join(d.root, ".gitattributes"), "a.txt filter=slow\n");
  writeFileSync(join(d.root, "a.txt"), "one\n");
  writeFileSync(join(d.root, "b.txt"), "two\n");
  git(d.root, "add", "-A", ":!.dazzle");
  git(d.root, "commit", "-qm", "x");
  if (filter) git(d.root, "config", "filter.slow.smudge", filter);
  if (filter) git(d.root, "config", "filter.slow.required", "true");
  return d;
}
const out = (d: Dazzle, agent: string, n = 0) => read(paths(d.dir).run(agent, runs(d, agent)[n]!.id, "jsonl"));

/** Work in a folder that git could throw away: changed, staged and untracked files, and a lock. Returns a look at all of it. */
function canary(cwd: string) {
  const at = (f: string) => join(cwd, f), lock = resolve(cwd, git(cwd, "rev-parse", "--git-path", "index.lock").trim());
  writeFileSync(at("b.txt"), "staged\n");
  git(cwd, "add", "b.txt");
  writeFileSync(at("a.txt"), "changed\n");
  writeFileSync(at("new.txt"), "untracked\n");
  writeFileSync(lock, "");
  return () => [read(at("a.txt")), read(at("b.txt")), read(at("new.txt")), git(cwd, "diff", "--cached"), git(cwd, "rev-parse", "HEAD"), existsSync(lock)];
}

test("while git makes a worktree everyone who needs none goes on, also across a killed supervisor; an agent git can't make one for works in the project root", async () => {
  const go = "until [ -f .dazzle/go ]; do sleep 0.05; done; cat"; // git runs it in the worktree
  const d = await project(["pike", "zebroid", "moss"], "true");
  git(d.root, "config", "filter.slow.smudge", `touch ${d.dir}/filling; ${go.replace(".dazzle", d.dir)}`);
  const first = up(d);
  says("zebroid", "@pike go", d);
  await until(() => existsSync(join(d.dir, "filling")), "git to begin");
  says("zebroid", "@moss go", d); // needs a worktree too, and waits its turn
  says("zebroid", "@quagga go", d);
  expect(await done(d, "quagga")).toMatchObject([{ status: "ok" }]);
  expect([runs(d, "pike"), runs(d, "moss")]).toEqual([[], []]);
  expect(existsSync(paths(d.dir).workspace("moss"))).toBe(false);

  // Git goes on without the supervisor. The next one waits for it instead of starting another.
  first.kill("SIGKILL");
  await first.exited;
  symlinkSync(d.root, join(d.dir, "link"));
  up(d, { DAZZLE_DIR: join(d.dir, "link", ".dazzle") }); // the same dazzle by another path
  says("zebroid", "@quagga again", d);
  await done(d, "quagga", 2);
  expect(runs(d, "pike")).toEqual([]);
  writeFileSync(join(d.dir, "go"), "");
  const [pike] = await done(d, "pike");
  const ws = paths(d.dir).workspace("pike");
  expect(out(d, "pike")).toContain("on dazzle/pike with one two");
  expect(realpathSync(/Your workspace is (.*)\. Your notes/.exec(promptOf(d, pike!))![1]!)).toBe(ws);

  await done(d, "moss");
  expect(out(d, "moss")).toContain("on dazzle/moss with one two");

  git(d.root, "config", "filter.slow.smudge", "no-such-tool");
  says("pike", "@zebroid go", d);
  const [zebroid] = await done(d, "zebroid");
  expect(realpathSync(/^at (.*) on /.exec(out(d, "zebroid"))![1]!)).toBe(d.root);
  expect(realpathSync(/Your workspace is (.*)\. Your notes/.exec(promptOf(d, zebroid!))![1]!)).toBe(d.root);
});

// What can be in the workspace's place next to a `checkout` file whose process is gone.
const own = (d: Dazzle, ws: string, agent: string) => git(d.root, "worktree", "add", "-q", "-b", `dazzle/${agent}`, ws);
const folder = (ws: string, dotgit?: string) => {
  mkdirSync(ws);
  writeFileSync(join(ws, "theirs.txt"), "theirs\n");
  if (dotgit) writeFileSync(join(ws, ".git"), dotgit);
};
const LEFT: Record<string, (d: Dazzle, ws: string, agent: string) => void> = {
  empty: (_, ws) => mkdirSync(ws),
  nogit: (_, ws) => folder(ws),
  pruned: (d, ws) => folder(ws, `gitdir: ${d.root}/.git/worktrees/none\n`),
  projects: (d, ws) => folder(ws, `gitdir: ${d.root}/.git\n`),
  mates: (d, ws) => folder(ws, read(join(paths(d.dir).workspace("mate"), ".git"))),
  link: (d, ws) => symlinkSync(d.root, ws),
  half: (d, ws, agent) => {
    own(d, ws, agent);
    const record = /gitdir: (.*)/.exec(read(join(ws, ".git")))![1]!;
    renameSync(join(record, "index"), join(record, "index.lock"));
    writeFileSync(join(record, "locked"), "initializing");
    rmSync(join(ws, "b.txt"));
  },
  worked: (d, ws, agent) => (own(d, ws, agent), canary(ws)),
};

test("a worktree that was cut off is left as it is: the agent works in the project root, the log says so once, and mending it by hand works", async () => {
  const names = Object.keys(LEFT), d = await project([...names, "none", "mate"]);
  own(d, paths(d.dir).workspace("mate"), "mate");
  const looks = [canary(d.root), canary(paths(d.dir).workspace("mate"))];
  for (const a of names) LEFT[a]!(d, paths(d.dir).workspace(a), a);
  for (const a of [...names, "none"]) writeFileSync(paths(d.dir).checkout(a), "");
  writeFileSync(paths(d.dir).checkout("empty"), `${process.pid}\n`); // another process has that pid now
  // Every file and link in the workspaces, and git's records of them.
  const all = () => [...looks.map((l) => l()), Bun.spawnSync(["sh", "-c", `ls -lRi .git/worktrees; for a in ${names.join(" ")}; do ls -ldi .dazzle/state/agents/$a/workspace; [ $a = link ] || find .dazzle/state/agents/$a/workspace -type f -exec cksum {} +; done`], { cwd: d.root }).stdout.toString()];
  const before = all();

  up(d, { GIT_DIR: join(d.root, ".git"), GIT_WORK_TREE: d.root });
  for (const n of [1, 2]) {
    says("mate", names.map((a) => `@${a}`).join(" "), d);
    for (const a of names) await done(d, a, n);
  }
  expect(all()).toEqual(before);
  for (const a of names) expect([a, out(d, a), out(d, a, 1)]).toEqual([a, expect.stringContaining(`at ${d.root} on `), expect.stringContaining(`at ${d.root} on `)]);
  const told = d.db.query("SELECT body FROM messages WHERE channel = 'log' AND body LIKE '%cut off%' ORDER BY body").all() as { body: string }[];
  expect(told.map((m) => m.body.split(" ")[0])).toEqual([...names].sort());

  // Cut off before there was a folder, there is nothing to leave alone. The other one is mended as the log says.
  const half = paths(d.dir).workspace("half");
  rmSync(half, { recursive: true });
  const cmd = told.find((m) => m.body.startsWith("half "))!.body.split("in the project: ")[1]!;
  expect(Bun.spawnSync(["sh", "-c", cmd], { cwd: d.root }).exitCode).toBe(0);
  says("mate", "@half @none", d);
  await done(d, "half", 3);
  await done(d, "none");
  for (const [a, n] of [["half", 2], ["none", 0]] as const) {
    expect(out(d, a, n)).toContain(`at ${paths(d.dir).workspace(a)} `);
    expect(git(paths(d.dir).workspace(a), "status", "--porcelain", "-b")).toBe(`## dazzle/${a}\n`);
  }
});
