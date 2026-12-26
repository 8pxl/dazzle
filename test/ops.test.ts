// Setup and upkeep: templates, shared formulas, the registry, service files, doctor, export, skills, backups.
import { Database } from "bun:sqlite";
import { afterAll, expect, setDefaultTimeout, test as serial } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as board from "../src/board";
import { paths } from "../src/dir";
import { token } from "../src/agents";
import { appliedFormula } from "../src/formula";
import { service } from "../src/service";
import { CLI, cleanup, type Dazzle, done, dz, fake, mk, stopSupervisors, until, up } from "./helpers";

// These tests start real processes, which is slow on a busy machine. Bun's five seconds failed them for being slow, not wrong.
setDefaultTimeout(120_000);

// Every test has its own dazzle and supervisor, so they run at once; the supervisors stop at the end.
const test = serial.concurrent;
afterAll(stopSupervisors);
afterAll(cleanup);

const scratch: string[] = [];
afterAll(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => (scratch.push(mkdtempSync(join(tmpdir(), "dazzle-ops-"))), scratch.at(-1)!);

/** Run the CLI in a folder that isn't a dazzle yet. */
async function cli(cwd: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", CLI, ...args], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}
const agents = (dir: string) => {
  const db = new Database(join(dir, ".dazzle", "state", "board.db"), { readonly: true });
  const rows = db.query("SELECT name, role, persona_path FROM agents ORDER BY created_at, rowid").all() as { name: string; role: string; persona_path: string | null }[];
  const f = appliedFormula(db);
  db.close();
  return { rows, f };
};

test("every built-in template makes a working dazzle with the git rules pinned", async () => {
  const expected: Record<string, string[]> = {
    blank: ["lead"],
    "software-team": ["lead", "personas/builder.md", "personas/builder.md", "personas/reviewer.md"],
    research: ["lead", "personas/researcher.md", "personas/researcher.md", "personas/skeptic.md"],
    "personal-ops": ["lead"],
  };
  await Promise.all(Object.entries(expected).map(async ([name, team]) => {
    const root = tmp();
    const r = await cli(root, ["init", "--template", name]);
    if (r.code !== 0) throw new Error(`init --template ${name} failed: ${r.err}`);
    const { rows, f } = agents(root);
    expect(rows.map((a) => (a.role === "lead" ? "lead" : a.persona_path))).toEqual(team);
    expect(rows[0]!.name).toBe("quagga"); // the lead gets the first name in the pool
    expect(f.human).toBe("kei"); // from $USER
    expect(f.rules.join("\n")).toContain("Use semantic commits");
    expect(f.rules.join("\n")).toContain("Never add AI attribution");
    expect(readFileSync(join(root, ".dazzle", ".gitignore"), "utf8")).toContain("state/");
  }));
});

test("init --from a shared formula brings its personas, and a failed init leaves nothing behind", async () => {
  const shared = tmp();
  mkdirSync(join(shared, "personas"));
  writeFileSync(join(shared, "team.toml"), `[dazzle]\nname = "shared"\nhuman = "ada"\n[[agent]]\npersona = "personas/scout.md"\n[[rule]]\ntext = "Be kind."\n`);
  writeFileSync(join(shared, "personas", "scout.md"), "You scout.\n");
  writeFileSync(join(shared, "GOAL.md"), "Map the territory.\n");

  const root = tmp();
  expect((await cli(root, ["init", "--from", join(shared, "team.toml")])).code).toBe(0);
  expect(agents(root).rows.map((a) => a.persona_path)).toEqual([null, "personas/scout.md"]);
  expect(readFileSync(join(root, ".dazzle", "GOAL.md"), "utf8")).toBe("Map the territory.\n");
  expect(readFileSync(join(root, ".dazzle", "personas", "scout.md"), "utf8")).toBe("You scout.\n");

  rmSync(join(shared, "personas", "scout.md"));
  await Promise.all([["init", "--from", join(shared, "team.toml")], ["init", "--template", "nope"], ["init", "--from", join(shared, "missing.toml")]].map(async (args) => {
    const empty = tmp();
    expect((await cli(empty, args)).code).toBe(1);
    expect(readdirSync(empty)).toEqual([]);
  }));
});

test("a cloned repository's .dazzle/ has no state: init sets it up and keeps the committed files", async () => {
  const root = tmp(), env = { XDG_CONFIG_HOME: tmp() }, dir = join(root, ".dazzle");
  await cli(root, ["init", "--template", "software-team"], env);
  writeFileSync(join(dir, "personas", "reviewer.md"), "You review. Edited by the team.\n");
  rmSync(join(dir, "state"), { recursive: true }); // what a fresh clone looks like

  const before = await cli(root, ["status"], env);
  expect(before.code).toBe(1);
  expect(before.err).toContain("dazzle init");
  expect((await cli(root, ["init", "--template", "research"], env)).err).toContain("already has a formula");

  const r = await cli(root, ["init"], env);
  expect(r.out).toContain("Set up the dazzle already in");
  expect(agents(root).rows.map((a) => a.role)).toEqual(["lead", "member", "member", "member"]);
  expect(readFileSync(join(dir, "personas", "reviewer.md"), "utf8")).toBe("You review. Edited by the team.\n");
  expect((await cli(root, ["init"], env)).err).toContain("already exists");
});

test("the registry lists this machine's dazzles and forgets deleted ones", async () => {
  const config = tmp(), a = tmp(), b = tmp();
  const env = { XDG_CONFIG_HOME: config };
  expect((await cli(a, ["ls"], env)).out).toContain("No dazzles yet");
  await cli(a, ["init"], env);
  await cli(b, ["init", "--template", "software-team"], env);
  const ls = await cli(tmp(), ["ls"], env); // from anywhere
  expect(ls.out).toContain(`· down · 1 agent, 0 running · ${join(a, ".dazzle")}`);
  expect(ls.out).toContain(`· down · 4 agents, 0 running · ${join(b, ".dazzle")}`);
  rmSync(join(a, ".dazzle"), { recursive: true });
  expect((await cli(b, ["ls"], env)).out.trim().split("\n").length).toBe(1);
  expect(readFileSync(join(config, "dazzle", "registry"), "utf8")).toBe(`${join(b, ".dazzle")}\n`);
});

test("service files: a launchd plist on macOS, a systemd unit on Linux", () => {
  const o = { argv: ["/opt/R&D tools/dazzle"], path: "/usr/bin:/bin", home: "/Users/kei" };
  const mac = service("/Users/kei/work/launch & co/.dazzle", "Launch & Co", "darwin", o);
  expect(mac.label).toMatch(/^dev\.dazzle\.launch-co-[0-9a-f]{6}$/);
  expect(mac.file).toBe(`/Users/kei/Library/LaunchAgents/${mac.label}.plist`);
  expect(mac.content).toStartWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist');
  // launchd can't run here, but a real plist parser can read the file back.
  if (Bun.which("python3")) {
    const py = Bun.spawnSync(["python3", "-c", "import plistlib,sys,json; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))"], { stdin: Buffer.from(mac.content) });
    expect(JSON.parse(py.stdout.toString())).toEqual({
      Label: mac.label,
      ProgramArguments: ["/opt/R&D tools/dazzle", "up"],
      EnvironmentVariables: { DAZZLE_DIR: "/Users/kei/work/launch & co/.dazzle", PATH: "/usr/bin:/bin" },
      WorkingDirectory: "/Users/kei/work/launch & co",
      RunAtLoad: true,
      KeepAlive: true,
      AbandonProcessGroup: true,
      StandardOutPath: "/Users/kei/work/launch & co/.dazzle/state/supervisor/supervisor.log",
      StandardErrorPath: "/Users/kei/work/launch & co/.dazzle/state/supervisor/supervisor.log",
    });
  }

  const linux = service('/home/kei/50% "done"/.dazzle', "launch", "linux", { ...o, argv: ["/usr/local/bin/bun", "/src/my cli.ts"], home: "/home/kei" });
  expect(linux.label).toMatch(/^dazzle-launch-[0-9a-f]{6}\.service$/);
  expect(linux.file).toBe(join(process.env.XDG_CONFIG_HOME!, "systemd", "user", linux.label));
  expect(linux.content).toContain('ExecStart="/usr/local/bin/bun" "/src/my cli.ts" "up"\n');
  expect(linux.content).toContain('Environment="DAZZLE_DIR=/home/kei/50%% \\"done\\"/.dazzle"\n');
  expect(linux.content).toContain("KillMode=process\n"); // stopping the service must not kill running agents
  expect(linux.content).toContain("Restart=always\n");
  expect(linux.content).toContain("WantedBy=default.target\n");

  // Two dazzles with the same name in different folders get different services.
  expect(service("/a/.dazzle", "launch", "linux", o).label).not.toBe(service("/b/.dazzle", "launch", "linux", o).label);
});

test("doctor reports what is wrong and exits non-zero only for real problems", async () => {
  const d = await fake("true");
  const check = async () => Object.fromEntries(((await dz(d, ["doctor", "--json"])).json() as { check: string; level: string; detail: string }[]).map((c) => [c.check, c]));
  let c = await check();
  expect(c.supervisor).toMatchObject({ level: "warn" });
  for (const ok of ["schema", "search", "service", "harness sh", "formula"]) expect(c[ok]).toMatchObject({ level: "ok" });
  expect(c.goal!.detail).toContain("not set yet");
  expect((await dz(d, ["doctor"])).code).toBe(0); // warnings only

  // An unapplied edit, a run whose process is gone, and a harness that isn't installed.
  writeFileSync(paths(d.dir).formula, readFileSync(paths(d.dir).formula, "utf8").replace(/command = ".*"/, 'command = "no-such-harness --go"'));
  expect((await check()).formula!.detail).toContain("aren't applied");
  await dz(d, ["apply"]);
  d.db.run("INSERT INTO runs (agent, harness, pid, started_at) VALUES ('pike', 'command', 2147483600, ?)", [new Date().toISOString()]);
  c = await check();
  expect(c.runs).toMatchObject({ level: "warn" });
  expect(c.runs!.detail).toContain("pike run 1");
  expect(c["harness no-such-harness"]).toMatchObject({ level: "fail" });
  expect(c["harness no-such-harness"]!.detail).toContain("quagga, pike, zebroid need it");
  const text = await dz(d, ["doctor"]);
  expect(text.code).toBe(1);
  expect(text.out).toContain("FAIL  harness no-such-harness");
});

test("export gives the whole board as JSON or Markdown", async () => {
  const d = await mk({ agents: ["pike"] });
  const root = board.post(d.db, { name: "kei", human: true }, { channel: "work", body: "Migrate the settings page", tags: ["web-app"] });
  board.post(d.db, { name: "pike", human: false }, { replyTo: root.id, body: "on it\n\n```sh\nmake migrate\n```" });
  board.claim(d.db, { name: "pike", human: false }, root.id);

  const j = (await dz(d, ["export"])).json();
  expect(j.agents.map((a: any) => a.name)).toEqual(["quagga", "pike"]);
  expect(j.messages.find((m: any) => m.id === root.id)).toMatchObject({ channel: "work", author: "kei", state: "claimed", claimed_by: "pike", mentions: [] });
  expect(j.messages.some((m: any) => m.channel === "log" && m.body.includes("pike claimed"))).toBe(true);
  expect(j.tags).toEqual([{ thread_id: root.id, tag: "web-app" }]);
  expect(JSON.stringify(j)).not.toContain(token(d.dir, "pike")); // no agent's token leaves with the export

  const md = (await dz(d, ["export", "--md"])).out;
  expect(md).toContain(`## work\n\n**kei** · #${root.id} ·`);
  expect(md).toContain("(claimed by pike) · tagged web-app\n\nMigrate the settings page");
  expect(md).toContain("> on it\n> \n> ```sh\n> make migrate\n> ```");
  expect(md.indexOf("## work")).toBeLessThan(md.indexOf("## log")); // the log comes last
  expect(md).not.toContain("new mention"); // pike's reply is waiting for kei, but the footer stays out of the document
});

test("skill setup installs a stub that points at the guide, and remove deletes it", async () => {
  const home = tmp();
  const env = { HOME: home };
  const file = join(home, ".claude", "skills", "dazzle", "SKILL.md");
  expect((await cli(home, ["skill", "setup"], env)).out).toContain(file);
  const stub = readFileSync(file, "utf8");
  expect(stub).toStartWith("---\nname: dazzle\ndescription: ");
  expect(stub).toContain("dazzle guide --operator");
  expect((await cli(home, ["skill", "setup", "--harness", "codex"], env)).out).toContain(join(home, ".codex", "skills", "dazzle", "SKILL.md"));
  expect((await cli(home, ["skill", "remove"], env)).out).toContain("Removed");
  expect(existsSync(join(home, ".claude", "skills", "dazzle"))).toBe(false);
  expect((await cli(home, ["skill", "remove"], env)).out).toContain("wasn't installed");
  expect((await cli(home, ["skill", "setup", "--harness", "vim"], env)).err).toContain("no skill folder is known");
  // The operator guide it points at exists and covers running a dazzle.
  expect((await cli(home, ["guide", "--operator"], env)).out).toContain("dazzle up --daemon");
});

test("the supervisor snapshots the board daily and keeps the last seven", async () => {
  const d: Dazzle = await fake("true");
  board.post(d.db, { name: "kei", human: true }, { body: "keep this safe" });
  const dir = paths(d.dir).backups;
  mkdirSync(dir, { recursive: true });
  for (let day = 1; day <= 9; day++) writeFileSync(join(dir, `board-2026-01-0${day}.db`), "old");
  for (const end of ["", "-journal"]) writeFileSync(join(dir, `board-2026-01-10.db.99.tmp${end}`), "half"); // from a supervisor that died copying
  up(d, { TZ: Intl.DateTimeFormat().resolvedOptions().timeZone }); // bun test may run in UTC while its children run in local time
  const today = `board-${new Date().toLocaleDateString("sv")}.db`;
  await until(() => existsSync(join(dir, today)) && readdirSync(dir).length === 7, "the backup and the pruning");
  expect(readdirSync(dir).sort()).toEqual(["board-2026-01-04.db", "board-2026-01-05.db", "board-2026-01-06.db", "board-2026-01-07.db", "board-2026-01-08.db", "board-2026-01-09.db", today]);
  const snap = new Database(join(dir, today), { readonly: true });
  expect(snap.query("SELECT body FROM messages WHERE author = 'kei'").get()).toEqual({ body: "keep this safe" });
  snap.close();
});

test("a snapshot that can't be made is logged, leaves nothing and stops nothing, and is made once it can be", async () => {
  const d: Dazzle = await fake("true", { agents: ["pike"] });
  const dir = paths(d.dir).backups, env = { TZ: Intl.DateTimeFormat().resolvedOptions().timeZone };
  mkdirSync(dir, { recursive: true });
  Bun.spawnSync(["chmod", "a-w", dir]);
  const s = up(d, env);
  await until(() => existsSync(paths(d.dir).log) && readFileSync(paths(d.dir).log, "utf8").includes("snapshot failed"), "the failure in the log");
  board.post(d.db, { name: "kei", human: true }, { body: "@pike go" });
  await done(d, "pike");
  expect(readdirSync(dir)).toEqual([]);
  s.kill();
  expect(await s.exited).toBe(0);
  Bun.spawnSync(["chmod", "u+w", dir]);
  up(d, env);
  await until(() => readdirSync(dir).join() === `board-${new Date().toLocaleDateString("sv")}.db`, "the snapshot");
});

test("transcript --tail shows only the end of a run's output and says what it left out", async () => {
  const d = await mk({ agents: ["pike"] });
  const id = Number(d.db.run("INSERT INTO runs (agent, harness, started_at, status) VALUES ('pike', 'command', ?, 'ok')", [new Date().toISOString()]).lastInsertRowid);
  mkdirSync(join(paths(d.dir).run("pike", id, "jsonl"), ".."), { recursive: true });
  writeFileSync(paths(d.dir).run("pike", id, "prompt"), "the prompt");
  writeFileSync(paths(d.dir).run("pike", id, "jsonl"), "one\ntwo\nthree\n");

  const whole = await dz(d, ["transcript", "pike"]);
  expect(whole.out).toContain("── what it did ──\none\ntwo\nthree");
  expect(whole.out).not.toContain("left out");
  expect((await dz(d, ["transcript", "pike", "--json"])).json()).not.toHaveProperty("omitted");

  const cut = await dz(d, ["transcript", "pike", "--tail", "2"]);
  expect(cut.out).toContain("the prompt");
  expect(cut.out).toContain("── what it did ──\n… 1 earlier line left out\ntwo\nthree");
  expect((await dz(d, ["transcript", String(id), "--tail=1", "--json"])).json()).toMatchObject({ lines: ["three"], omitted: 2 });
  expect((await dz(d, ["transcript", "pike", "--tail", "9", "--json"])).json()).toMatchObject({ lines: ["one", "two", "three"], omitted: 0 });
  expect((await dz(d, ["transcript", "pike", "--tail", "9"])).out).not.toContain("left out");

  for (const r of await Promise.all(["0", "-1", "1.5", "two", ""].map((bad) => dz(d, ["transcript", "pike", `--tail=${bad}`])))) {
    expect(r.code).toBe(1);
    expect(r.err).toContain("--tail needs a positive whole number");
  }
});

test("a command leaves the WAL to SQLite however it ends, instead of flushing it to disk on the way out", async () => {
  const d = await mk({ agents: ["pike"] }); // d.db stays open, as a supervisor's would
  const wal = () => statSync(`${paths(d.dir).db}-wal`).size;
  await dz(d, ["post", "one"]);
  const size = wal();
  expect(size).toBeGreaterThan(0); // Bun empties the WAL of a board still open at exit
  for (const args of [["read"], ["sql", "SELECT nope"], ["reply", "999", "no such message"]]) {
    const r = await dz(d, args);
    expect(r.code).toBe(args[0] === "read" ? 0 : 1);
    expect(wal()).toBeGreaterThanOrEqual(size);
  }
  expect(d.db.query("SELECT count(*) AS n FROM messages WHERE body = 'one'").get()).toEqual({ n: 1 });
});

if (process.platform === "linux") test("a command that wrote syncs before it says so, a read syncs nothing, and a failed sync is an error", async () => {
  const d = await mk({ agents: ["pike"] });
  // While this file is there, a sync empties the WAL and removes it: that shows which commands sync.
  const failed = `${paths(d.dir).db}-wal-unsynced`;
  const id = board.post(d.db, { name: "kei", human: true }, { body: "@pike look" }).id;
  d.db.run("INSERT INTO runs (agent, harness, started_at) VALUES ('pike', 'command', ?)", [new Date().toISOString()]);
  const syncs = async (args: string[]) => {
    writeFileSync(failed, "");
    expect((await dz(d, args, { as: "pike" })).code).toBe(0);
    return !existsSync(failed);
  };
  for (const args of [["wait"], ["read"], ["claim", String(id)], ["post", "hi", "--id"], ["sleep", "bye"]]) expect([args[0], await syncs(args)]).toEqual([args[0], true]);
  await dz(d, ["read"], { as: "pike" });
  for (const args of [["read"], ["whoami"]]) expect([args[0], await syncs(args)]).toEqual([args[0], false]);

  rmSync(failed, { force: true });
  mkdirSync(failed); // it can't be removed, as on a disk that goes on failing
  const r = await dz(d, ["post", "lost?"]);
  expect([r.code, r.out]).toEqual([1, ""]);
  expect(r.err).toContain("on the board, so don't send it again");
  expect((await dz(d, ["read"], { as: "pike" })).code).toBe(1); // it moved a read position
  expect((await dz(d, ["whoami"], { as: "pike" })).code).toBe(0);
});
