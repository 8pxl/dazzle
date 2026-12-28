// The supervisor, driven end to end with fake agents: small shell scripts run through the
// `command` harness. No network and no LLM.
import { afterAll, expect, setDefaultTimeout, test as serial } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { TESTED } from "../src/adapters/claude-code";
import { roster } from "../src/agents";
import { log, post } from "../src/board";
import { paths, shq } from "../src/dir";
import { appliedFormula } from "../src/formula";
import { down, fireSchedules, liveShell, lockHeld, Supervisor, supervisorPid } from "../src/supervisor";
import { spentToday } from "../src/wakes";
import { cleanup, type Dazzle, done, dz, ECHO, fake, GATE, mk, open, promptOf as prompt, runs, says, sleep, stopSupervisors, until, up } from "./helpers";

// These tests start real processes, which is slow on a busy machine. Bun's five seconds failed them for being slow, not wrong.
setDefaultTimeout(120_000);

// Every test has its own dazzle and supervisor, so they run at once; the supervisors stop at the end.
const test = serial.concurrent;
afterAll(stopSupervisors);
afterAll(cleanup);

const replies = (d: Dazzle, to: number) => (d.db.query("SELECT author, body FROM messages WHERE reply_to = ? ORDER BY id").all(to) as { author: string; body: string }[]).map((r) => `${r.author}: ${r.body}`);

test("a mention wakes one agent, which replies and sleeps; mentions while idle merge into one run", async () => {
  const d = await fake(ECHO);
  const ask = says("zebroid", "@pike which branch has the auth fix?", d);
  says("zebroid", "@pike also: is staging up?", d);
  says("zebroid", "@pike and one more thing", d);
  up(d);
  const [run] = await done(d, "pike");
  expect(run).toMatchObject({ status: "ok", exit_code: 0, summary: `replied to ${ask.id}`, harness: "command" });
  expect(replies(d, ask.id)).toEqual(["pike: got it"]);
  // The reply woke zebroid (its author); nobody else ran.
  expect(await done(d, "zebroid")).toMatchObject([{ status: "ok", summary: "nothing to do" }]);
  await sleep(300);
  expect(runs(d, "pike").length).toBe(1);
  expect(runs(d, "quagga").length).toBe(0);
  expect(d.db.query("SELECT body FROM messages WHERE channel = 'log' AND body LIKE 'pike ended run%'").get()).toEqual({ body: `pike ended run ${run!.id}: replied to ${ask.id}` });

  // The run's prompt: who it is, the goal, the pinned rules, the guide, then why it woke.
  const p = prompt(d, run!);
  expect(p).toContain('You are pike, a member of the dazzle "t"');
  expect(p).toContain("Never touch the prod database.");
  expect(p).toContain("## Use dazzle terminology");
  expect(p).toContain("- zebroid mentioned you in general (#" + ask.id + ")");
  expect(p).toContain("@pike and one more thing");

  const t = await dz(d, ["transcript", "pike"]);
  expect(t.out).toContain(`run ${run!.id} · pike · ok`);
  expect(t.out).toContain("@pike which branch has the auth fix?");
});

test("a mention that arrives during a run stays pending and starts the next run", async () => {
  const d = await fake(`${GATE}\n${ECHO}`);
  const first = says("zebroid", "@pike first", d);
  up(d);
  await until(() => runs(d, "pike").length === 1, "the first run to start");
  const second = says("zebroid", "@pike second", d);
  open(d);
  const [r1, r2] = await done(d, "pike", 2);
  // Run 1 wasn't given the second mention. (Its situation block may still list the new thread.)
  const given = (p: string) => p.slice(0, p.indexOf("# How things stand"));
  expect(given(prompt(d, r1!))).not.toContain("@pike second");
  expect(given(prompt(d, r2!))).toContain("@pike second");
  expect(replies(d, first.id)).toEqual(["pike: got it"]);
  expect(replies(d, second.id)).toEqual(["pike: got it"]);
});

test("a crashed run is recorded, its wakes are queued again, and the lead is told once", async () => {
  // Crashes the first time, works the second.
  const d = await fake(`if [ ! -f crashed ]; then touch crashed; echo "boom" >&2; exit 3; fi\n${ECHO}`);
  const ask = says("zebroid", "@pike do X", d);
  up(d);
  const [crashed] = await done(d, "pike");
  expect(crashed).toMatchObject({ status: "crashed", exit_code: 3 });
  const wake = d.db.query("SELECT status, run_id, due_at FROM wakes WHERE agent = 'pike' AND source_msg = ?").get(ask.id) as { status: string; run_id: number | null; due_at: string };
  expect(wake).toMatchObject({ status: "pending", run_id: null });
  expect(Date.parse(wake.due_at)).toBeGreaterThan(Date.now() + 5_000); // retried after a pause, not in a tight loop
  const note = d.db.query("SELECT id, body FROM messages WHERE channel = 'log' AND body LIKE '%crashed%'").get() as { id: number; body: string };
  expect(note.body).toContain(`pike's run ${crashed!.id} crashed (exit code 3)`);
  expect(d.db.query("SELECT agent, reason FROM wakes WHERE source_msg = ?").all(note.id)).toEqual([{ agent: "quagga", reason: "system" }]);
  expect((await dz(d, ["transcript", String(crashed!.id)])).out).toContain("boom");

  d.db.run("UPDATE wakes SET due_at = ? WHERE agent = 'pike'", [new Date().toISOString()]); // skip the pause
  const [, retry] = await done(d, "pike", 2);
  expect(retry).toMatchObject({ status: "ok" });
  expect(prompt(d, retry!)).toContain(`Your previous run (${crashed!.id}) crashed`);
  expect(replies(d, ask.id)).toEqual(["pike: got it"]);
});

test("kill -9 of the supervisor mid-run loses nothing: a new one adopts the run", async () => {
  const d = await fake(`${GATE}\n${ECHO}`);
  const ask = says("zebroid", "@pike do X", d);
  const first = up(d);
  const pid = (await until(() => runs(d, "pike")[0]?.pid, "the run to start")) as number;
  first.kill("SIGKILL");
  await first.exited;
  await until(() => !lockHeld(d.dir), "the dead supervisor's lock to clear");
  expect(() => process.kill(pid, 0)).not.toThrow(); // the agent is still working

  up(d);
  await until(() => existsSync(paths(d.dir).log) && readFileSync(paths(d.dir).log, "utf8").includes("adopted run"), "the new supervisor to adopt the run");
  open(d);
  const [run, ...more] = await done(d, "pike");
  expect(run).toMatchObject({ status: "ok", exit_code: 0, pid });
  expect(more).toEqual([]); // adopted, not started again
  expect(replies(d, ask.id)).toEqual(["pike: got it"]);
});

test("a restart adopts exactly the runs whose recorded pid is still theirs", async () => {
  const d = await fake(GATE);
  const log = (id: number) => paths(d.dir).run("pike", id, "jsonl");
  const start = (script: string) => Bun.spawn(["/bin/sh", "-c", script], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  const wait = "read x; true"; // waits for the pipe in the shell itself, so the shell stays the process we look at
  const other = start(`: ${log(80)}; ${wait}`), gone = start("true");
  await gone.exited;
  const long = start(`: ${"x".repeat(100_000)}\n: ${log(2)}; ${wait}`);
  // Its later lines look like lines of ps about the other process, which is not run 3.
  const many = start(`:\n: '\n${other.pid} ${log(3)}\n'\n: ${log(1)}\n${wait}`);
  try {
    const pids: Record<number, number> = { 1: many.pid, 2: long.pid, 3: other.pid, 4: gone.pid, 8: other.pid };
    for (const [id, pid] of Object.entries(pids)) d.db.run("INSERT INTO runs (id, agent, harness, started_at, pid) VALUES (?, 'pike', 'command', ?, ?)", [id, new Date().toISOString(), pid]);
    const s = new Supervisor(d.dir), said: string[] = [];
    s.say = (line) => void said.push(line);
    s.boot();
    s.db.close();
    expect(said.map((line) => line.split(" (")[0]!)).toEqual(["adopted run 1", "adopted run 2"]);
    expect(runs(d, "pike").filter((r) => r.pid).map((r) => r.id)).toEqual([1, 2, 4]); // 4 is dead, which the next tick finds out
  } finally {
    for (const p of [other, long, many]) p.kill("SIGKILL");
  }
});

test("after the machine went down, the runs it cut off go on at once, but only the first time in a row", async () => {
  const names = ["cut", "reused", "nopid", "exited", "twice", "working"];
  const d = await fake("true", { agents: names, extra: "max_agents = 9" });
  const start = (script: string) => Bun.spawn(["/bin/sh", "-c", script], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  const other = start("read x; true"), gone = start("true"), working = start(`: ${paths(d.dir).run("working", 105, "jsonl")}; read x; true`);
  await gone.exited;
  // The runs as the last supervisor left them. The clock may be wrong until the network sets it, so their times say nothing.
  const reset = () => {
    d.db.run("DELETE FROM runs WHERE agent != 'quagga'");
    d.db.run("DELETE FROM wakes");
    const add = (id: number, agent: string, status: string, pid: number | null) => d.db.run("INSERT INTO runs (id, agent, harness, started_at, session_id, status, pid) VALUES (?, ?, 'command', '2099-01-01T00:00:00.000Z', 's1', ?, ?)", [id, agent, status, pid]);
    add(99, "twice", "crashed", null);
    names.forEach((name, i) => {
      add(100 + i, name, "running", name === "nopid" ? null : name === "reused" ? other.pid : name === "working" ? working.pid : gone.pid);
      d.db.run("INSERT INTO wakes (agent, reason, status, run_id, due_at) VALUES (?, 'schedule', 'taken', ?, ?)", [name, 100 + i, new Date().toISOString()]);
    });
    mkdirSync(dirname(paths(d.dir).run("exited", 103, "exit")), { recursive: true });
    writeFileSync(paths(d.dir).run("exited", 103, "exit"), "3\n");
  };
  // Start a supervisor and tick once. For each agent, every wake it has: how long it waits, or which run took it.
  const said: string[] = [];
  const tick = () => {
    const s = new Supervisor(d.dir), at = Date.now();
    s.say = (line) => void said.push(line);
    s.boot();
    s.tick();
    s.copy?.terminate();
    s.db.close();
    const wakes = d.db.query("SELECT agent, status, run_id, due_at FROM wakes WHERE reason = 'schedule' ORDER BY agent").all() as { agent: string; status: string; run_id: number; due_at: string }[];
    return wakes.map((w) => `${w.agent} ${w.status === "taken" ? (w.run_id === 105 ? "goes on" : w.run_id > 105 ? "again" : "lost") : `${Math.floor((Date.parse(w.due_at) - at) / 15_000) * 15} s`}`);
  };
  const lastStart = (value: string) => d.db.run("UPDATE meta SET value = ? WHERE key = 'machine_start'", [value]);
  const crashes = ["cut 15 s", "exited 15 s", "nopid 15 s", "reused 15 s", "twice 30 s", "working goes on"];
  try {
    reset();
    expect(tick()).toEqual(crashes); // a board no supervisor has noted a start on
    const { value } = d.db.query("SELECT value FROM meta WHERE key = 'machine_start'").get() as { value: string };
    expect(value).toMatch(/^[0-9a-f-]{36}$/i);
    reset();
    expect(tick()).toEqual(crashes); // the machine stayed up
    reset();
    lastStart(""); // a system that didn't say
    expect(tick()).toEqual(crashes);
    reset();
    lastStart("an earlier start");
    said.length = 0;
    expect(tick()).toEqual(["cut again", "exited 15 s", "nopid again", "reused again", "twice 30 s", "working goes on"]);
    expect(said.filter((line) => line.includes("(cut)"))).toEqual(["run 100 (cut) crashed", expect.stringMatching(/^run \d+ \(cut\) started, resuming its session: schedule$/)]);
    expect(other.exitCode).toBe(null); // the program that now has a run's pid is left alone
  } finally {
    for (const p of [other, working]) p.kill("SIGKILL");
  }
});

test("if the try made at once after the machine went down fails, the pauses start as after a first crash; if the machine goes down again, as after a second", async () => {
  const d = await fake(`[ -f "$DAZZLE_DIR/offline" ] && exit 1\nsleep 60`, { agents: ["pike"] });
  d.db.run("INSERT INTO meta (key, value) VALUES ('machine_start', '')");
  const boot = () => {
    d.db.run("UPDATE meta SET value = 'an earlier start' WHERE key = 'machine_start'");
    const s = new Supervisor(d.dir);
    s.say = () => {};
    s.boot();
    return s;
  };
  const last = () => runs(d, "pike").at(-1)!;
  // How long the wake waits once the run is reaped, in seconds; 0 if the next run has taken it.
  const pause = (s: Supervisor) => {
    const { id } = last();
    s.tick();
    const { ended_at } = runs(d, "pike").find((r) => r.id === id)!, w = d.db.query("SELECT status, due_at FROM wakes WHERE agent = 'pike'").get() as { status: string; due_at: string };
    return w.status === "taken" ? 0 : Math.round((Date.parse(w.due_at) - Date.parse(ended_at!)) / 1000);
  };
  const cutOff = () => {
    d.db.run("INSERT INTO runs (agent, harness, started_at) VALUES ('pike', 'command', ?)", [new Date().toISOString()]);
    d.db.run("DELETE FROM wakes WHERE agent = 'pike'");
    d.db.run("INSERT INTO wakes (agent, reason, status, run_id, due_at) VALUES ('pike', 'schedule', 'taken', ?, ?)", [last().id, new Date().toISOString()]);
  };
  const ended = () => until(() => existsSync(paths(d.dir).run("pike", last().id, "exit")) && readFileSync(paths(d.dir).run("pike", last().id, "exit"), "utf8"), "the try to fail");

  // The network is not up yet, say.
  writeFileSync(join(d.dir, "offline"), "");
  cutOff();
  const s = boot();
  expect(pause(s)).toBe(0);
  for (const secs of [15, 30, 60]) {
    await ended();
    expect(pause(s)).toBe(secs);
    d.db.run("UPDATE wakes SET due_at = ? WHERE agent = 'pike'", [new Date().toISOString()]);
    s.tick(); // the next try
  }
  expect(d.db.query("SELECT count(*) AS n FROM wakes w JOIN messages m ON m.id = w.source_msg WHERE w.agent = 'quagga' AND m.body LIKE 'pike%crashed%'").get()).toEqual({ n: 1 }); // the lead is told once
  await ended();
  s.copy?.terminate();
  s.db.close();

  // The agent brings the machine down, and is tried again at once. The next supervisor knows nothing of that.
  rmSync(join(d.dir, "offline"));
  d.db.run("UPDATE runs SET status = 'ok' WHERE agent = 'pike'");
  cutOff();
  for (const secs of [0, 30]) {
    const s = boot();
    expect(pause(s)).toBe(secs);
    s.copy?.terminate();
    s.db.close();
    if (!secs) {
      const { pid } = last();
      process.kill(-pid!, "SIGKILL");
      await until(() => { try { process.kill(pid!, 0); return false; } catch { return true; } }, "the try to be gone");
    }
  }
});

test("a run that finishes while no supervisor is alive is picked up by the next one", async () => {
  const d = await fake(`${GATE}\n${ECHO}`);
  const ask = says("zebroid", "@pike do X", d);
  const first = up(d);
  await until(() => runs(d, "pike")[0]?.pid, "the run to start");
  first.kill("SIGKILL");
  open(d);
  await until(() => replies(d, ask.id).length === 1, "the agent to finish on its own");
  up(d);
  expect(await done(d, "pike")).toMatchObject([{ status: "ok", exit_code: 0 }]);
});

test("up --daemon starts a supervisor in the background, a second one refuses to start, and down stops it", async () => {
  const d = await fake(ECHO);
  const started = await dz(d, ["up", "--daemon", "--json"]);
  expect(started.code).toBe(0);
  expect(lockHeld(d.dir)).toBe(true);
  expect(Number(readFileSync(paths(d.dir).pid, "utf8"))).toBe(started.json().pid);
  const second = await dz(d, ["up"]);
  expect(second.code).toBe(1);
  expect(second.err).toContain("a supervisor is already running");
  expect((await dz(d, ["up"], { as: "pike" })).err).toContain("only the human");

  expect((await dz(d, ["status"])).out).toContain("supervisor: running");
  expect((await dz(d, ["down"])).out).toContain("Supervisor stopped.");
  expect(lockHeld(d.dir)).toBe(false);
  expect(existsSync(paths(d.dir).pid)).toBe(false);
  expect((await dz(d, ["down"])).out).toContain("No supervisor was running.");
});

// Alone, not alongside the others: on a loaded machine this test could hold its read past the second the supervisor waits.
serial("a probe reading the lock at the instant a supervisor starts neither blocks it nor reports it running", async () => {
  // Another process reads the lock file, as `status` does, and holds that read while the supervisor starts.
  const d = await fake(ECHO);
  mkdirSync(paths(d.dir).supervisor, { recursive: true });
  const reader = new Database(paths(d.dir).lock);
  reader.exec("BEGIN");
  reader.query("SELECT count(*) FROM sqlite_master").get();
  expect(lockHeld(d.dir)).toBe(false); // a read is not a supervisor
  const s = up(d);
  // Keep reading until the supervisor has the file open and is asking for the lock (Linux shows that in
  // /proc), so the read is in its way; elsewhere, for most of the second the supervisor is willing to wait.
  const proc = existsSync("/proc/self/fd");
  const opened = () => {
    try {
      return readdirSync(`/proc/${s.pid}/fd`).some((fd) => readlinkSync(`/proc/${s.pid}/fd/${fd}`) === paths(d.dir).lock);
    } catch {
      return false; // a file it closed, or the whole process, went away while we looked
    }
  };
  if (proc) await until(() => s.exitCode !== null || opened(), "the supervisor to open its lock");
  await sleep(proc ? 100 : 900);
  reader.exec("COMMIT");
  reader.close();
  await until(() => lockHeld(d.dir) || s.exitCode !== null, "the supervisor to take the lock or exit");
  expect(s.exitCode).toBe(null);
  expect(lockHeld(d.dir)).toBe(true);
  expect((await dz(d, ["down"])).out).toContain("Supervisor stopped.");
  // `down` in the gap between a supervisor taking the lock and writing its pid still stops it.
  const lock = new Database(paths(d.dir).lock);
  lock.exec("BEGIN EXCLUSIVE");
  const sup = Bun.spawn(["sleep", "60"]);
  const stopping = down(d.dir, false);
  writeFileSync(paths(d.dir).pid, String(sup.pid));
  await sup.exited;
  lock.close();
  expect((await stopping).stopped).toBe(true);
});

test("asking for the supervisor's pid never fails while it stops and removes the file", async () => {
  const d = await mk();
  mkdirSync(paths(d.dir).supervisor, { recursive: true });
  const lock = new Database(paths(d.dir).lock);
  lock.exec("BEGIN EXCLUSIVE");
  // Another process makes and removes the file without a pause, so that it often goes away between any two looks at it.
  const file = JSON.stringify(paths(d.dir).pid), fs = 'require("node:fs")';
  const churn = Bun.spawn(["bun", "-e", `const { writeFileSync, rmSync } = ${fs}; for (;;) { writeFileSync(${file}, "123"); rmSync(${file}); }`]);
  try {
    await until(() => existsSync(paths(d.dir).pid), "the file to come and go");
    const seen = new Set<number | null>();
    await until(() => {
      for (let i = 0; i < 200; i++) seen.add(supervisorPid(d.dir));
      return seen.has(null) && seen.has(123);
    }, "both answers");
  } finally {
    churn.kill("SIGKILL");
    lock.close();
  }
});

test("sleep sets the next wake, and a run that lingers after sleep is stopped", async () => {
  const d = await fake(`dazzle sleep --in 2h "Migrated 3 of 5 pages."\nsleep 30`);
  says("zebroid", "@pike do X", d);
  up(d, { DAZZLE_GRACE_MS: "300" });
  const t0 = Date.now();
  const [run] = await done(d, "pike");
  expect(run).toMatchObject({ status: "ok", summary: "Migrated 3 of 5 pages.", exit_code: null });
  const timer = d.db.query("SELECT due_at FROM wakes WHERE agent = 'pike' AND reason = 'timer' AND status = 'pending'").get() as { due_at: string };
  expect(Math.abs(Date.parse(timer.due_at) - (t0 + 2 * 3600_000))).toBeLessThan(60_000);
  await sleep(300);
  expect(runs(d, "pike").length).toBe(1); // a future timer doesn't wake it now
  expect((await dz(d, ["status"])).out).toMatch(/pike: idle, wakes \d{4}-/);
});

test("an agent stays alive across runs: its session is resumed unless it asks for a fresh one", async () => {
  // Prints a session id like a harness would, and does what the message that woke it says.
  const body = `echo "{\\"session_id\\":\\"s-$DAZZLE_RUN\\",\\"context\\":84600,\\"text\\":\\"resuming [$2]\\"}"
if grep -q 'please crash' "$1"; then exit 1; fi
if grep -q 'start fresh' "$1"; then dazzle sleep --fresh "starting over" >/dev/null; else dazzle sleep "napping" >/dev/null; fi`;
  const d = await fake(body, { args: "{session_id}" });
  up(d);
  const next = async (n: number, text: string) => {
    says("zebroid", `@pike ${text}`, d);
    const r = (await done(d, "pike", n))[n - 1]!;
    return { r, out: readFileSync(paths(d.dir).run("pike", r.id, "jsonl"), "utf8"), p: prompt(d, r) };
  };
  const one = await next(1, "hello");
  expect(one.out).toContain("resuming []");
  expect(one.p).toContain("# Your persona");

  const two = await next(2, "again");
  expect(two.out).toContain(`resuming [s-${one.r.id}]`);
  expect(two.p).not.toContain("# Your persona"); // a resumed session gets only the wake packet
  expect(two.p).toContain("@pike again");
  expect(runs(d, "pike")[0]!.context).toBe(84600); // the harness reported how big the session is

  const three = await next(3, "please start fresh after this");
  expect(three.out).toContain(`resuming [s-${two.r.id}]`);
  const four = await next(4, "hello again");
  expect(four.out).toContain("resuming []");
  expect(four.p).toContain("# Your persona");

  // A crash keeps the session: the next run picks up where the crashed one was.
  const five = await next(5, "please crash");
  expect(five.r.status).toBe("crashed");
  d.db.run("UPDATE wakes SET due_at = ? WHERE agent = 'pike' AND status = 'pending'", [new Date().toISOString()]);
  d.db.run("UPDATE messages SET body = 'edited by the test' WHERE body LIKE '%please crash%'");
  const six = (await done(d, "pike", 6))[5]!;
  expect(readFileSync(paths(d.dir).run("pike", six.id, "jsonl"), "utf8")).toContain(`resuming [s-${five.r.id}]`);
});

test("a resumed run is charged its own cost, though Claude Code reports the session's total", async () => {
  // A fake `claude` that prints the session total so far, as `claude -p --resume` does: 0.30, then
  // 0.71, then a run that reports nothing, then 1.16. Its fourth run asks for a fresh session.
  const totals = ["0.30", "0.71", "", "1.16", "0.20"];
  const d = await mk({ toml: `[dazzle]\nname = "t"\nhuman = "kei"\n[defaults]\nharness = "claude-code"\nworkspace = "shared"\n`, agents: ["pike"] });
  const bin = join(d.root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
n=$(( $(cat "${d.root}/n" 2>/dev/null || echo 0) + 1 )); echo $n > "${d.root}/n"
echo "$n $*" >> "${d.root}/args"
s=s1; [ $n -ge 5 ] && s=s2
echo "{\\"type\\":\\"system\\",\\"subtype\\":\\"init\\",\\"session_id\\":\\"$s\\"}"
t=$(echo '${totals.join(" ")}' | cut -d' ' -f$n)
[ -n "$t" ] && echo "{\\"type\\":\\"result\\",\\"session_id\\":\\"$s\\",\\"total_cost_usd\\":$t,\\"usage\\":{\\"input_tokens\\":10,\\"output_tokens\\":5}}"
[ $n = 4 ] && dazzle sleep --fresh 'starting over' >/dev/null
exit 0`,
    { mode: 0o755 },
  );
  up(d, { PATH: `${bin}:${process.env.PATH}` });
  for (let n = 1; n <= 4; n++) {
    says("zebroid", `@pike job ${n}`, d);
    await done(d, "pike", n);
  }
  const usd = () => runs(d, "pike").map((r) => (r.usd === null ? null : Math.round(r.usd * 100) / 100));
  expect(usd()).toEqual([0.3, 0.41, null, 0.45]); // the third run's share is counted in the fourth's
  expect(runs(d, "pike").map((r) => r.tokens)).toEqual([15, 15, null, 15]); // usage is per run already
  expect(spentToday(d.db)).toBeCloseTo(1.16);
  expect(roster(d.db).find((a) => a.name === "pike")!.usd).toBeCloseTo(1.16);

  // A fresh session starts counting from nothing.
  says("zebroid", "@pike job 5", d);
  await done(d, "pike", 5);
  expect(usd()).toEqual([0.3, 0.41, null, 0.45, 0.2]);
  expect(readFileSync(join(d.root, "args"), "utf8").split("\n").map((l) => l.includes("--resume s1"))).toEqual([false, true, true, true, false, false]);
});

test("a lost session starts afresh at once, and a run refused by a usage limit is tried again as it lifts", async () => {
  // A fake `claude` that prints what the real one does: while `gone` exists it can't resume, and `limit` holds the reset time it is refused with.
  const d = await mk({ toml: `[dazzle]\nname = "t"\nhuman = "kei"\n[defaults]\nharness = "claude-code"\nworkspace = "shared"\n[lead]\nharness = "command"\ncommand = "true"\n`, agents: ["pike"] });
  const bin = join(d.root, "bin"), flag = (f: string) => join(d.root, f);
  mkdirSync(bin);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
echo "$*" >> "${flag("args")}"
case "$*" in *--resume*) if [ -f "${flag("gone")}" ]; then
  echo '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"session_id":"s1","total_cost_usd":0,"usage":{},"errors":["No conversation found"]}'; exit 1
fi;; esac
echo '{"type":"system","subtype":"init","session_id":"s1"}'
if [ -f "${flag("limit")}" ]; then echo "{\\"type\\":\\"rate_limit_event\\",\\"rate_limit_info\\":{\\"status\\":\\"rejected\\",\\"resetsAt\\":$(cat "${flag("limit")}")}}"
  [ -f "${flag("answered")}" ] && echo '{"type":"assistant","message":{"content":[],"usage":{"input_tokens":9}}}'; exit 1
fi
echo '{"type":"result","subtype":"success","num_turns":1,"session_id":"s1","total_cost_usd":0,"usage":{}}'`,
    { mode: 0o755 },
  );
  const wokeLead = () => (d.db.query("SELECT count(*) AS n FROM wakes w JOIN messages m ON m.id = w.source_msg WHERE w.agent = 'quagga' AND m.body LIKE '%crashed%'").get() as { n: number }).n;
  up(d, { PATH: `${bin}:${process.env.PATH}` });
  says("zebroid", "@pike one", d);
  await done(d, "pike", 1);

  writeFileSync(flag("gone"), "");
  says("zebroid", "@pike two", d);
  const three = await done(d, "pike", 3);
  expect(three.map((r) => [r.status, r.session_id])).toEqual([["ok", "s1"], ["crashed", null], ["ok", "s1"]]);
  expect(Date.parse(three[2]!.started_at) - Date.parse(three[1]!.ended_at!)).toBeLessThan(5_000);
  expect(readFileSync(flag("args"), "utf8").trim().split("\n").map((l) => l.includes("--resume"))).toEqual([false, true, false]);
  expect(prompt(d, three[2]!)).toContain("@pike two");
  expect(wokeLead()).toBe(0);
  rmSync(flag("gone"));

  // Each refusal in a row, by the reset time it gives, and the pause that follows it, in seconds.
  let n = 3;
  const refused = async (reset: number | string) => {
    writeFileSync(flag("limit"), String(reset));
    if (n === 3) says("zebroid", "@pike three", d);
    else d.db.run("UPDATE wakes SET due_at = ? WHERE agent = 'pike' AND status = 'pending'", [new Date().toISOString()]);
    const r = (await done(d, "pike", ++n))[n - 1]!;
    expect(r.status).toBe("crashed");
    const { due_at } = d.db.query("SELECT due_at FROM wakes WHERE agent = 'pike' AND status = 'pending'").get() as { due_at: string };
    return { due: Date.parse(due_at), pause: Math.round((Date.parse(due_at) - Date.parse(r.ended_at!)) / 1000) };
  };
  const secs = Math.floor(Date.now() / 1000);
  expect((await refused(secs + 5 * 3600)).pause).toBe(900); // far off: the slowest pace
  expect(wokeLead()).toBe(1);
  // Times not to be believed leave the usual growing pause: past, in the wrong unit, not a time.
  expect((await refused(secs - 60)).pause).toBe(30);
  expect((await refused((secs + 60) * 1000)).pause).toBe(60);
  expect((await refused('"soon"')).pause).toBe(120);
  expect((await refused(secs + 60)).due).toBe((secs + 60) * 1000); // on the dot
  expect((await refused(secs + 60)).pause).toBe(480); // but not twice in a row
  // The model answered after all, so the limit isn't why the run crashed.
  writeFileSync(flag("answered"), "");
  expect((await refused(secs + 60)).pause).toBe(900);
  rmSync(flag("answered"));
  expect(wokeLead()).toBe(1);

  const lifts = Math.floor(Date.now() / 1000) + 3;
  expect((await refused(lifts)).due).toBe(lifts * 1000);
  rmSync(flag("limit"));
  const last = (await done(d, "pike", n + 1))[n]!;
  expect(last.status).toBe("ok");
  expect(Date.parse(last.started_at) - lifts * 1000).toBeGreaterThanOrEqual(0);
  expect(Date.parse(last.started_at) - lifts * 1000).toBeLessThan(5_000);
});

test("nothing wakes while paused or over the spend cap", async () => {
  const d = await fake(`echo '{"usd": 1.7}'\n${ECHO}`, { extra: "usd_per_day = 2" });
  await dz(d, ["pause"]);
  says("zebroid", "@pike do X", d);
  up(d);
  await sleep(500);
  expect(runs(d, "pike").length).toBe(0);
  await dz(d, ["resume"]);
  expect(await done(d, "pike")).toMatchObject([{ status: "ok", usd: 1.7 }]);

  // $1.70 of $2 is past 80%: the log says so and the lead is woken.
  const warn = await until(() => d.db.query("SELECT id FROM messages WHERE channel = 'log' AND body LIKE 'Spend is at $1.70%'").get() as { id: number } | null, "the 80% notice");
  expect(d.db.query("SELECT agent FROM wakes WHERE source_msg = ?").all(warn.id)).toEqual([{ agent: "quagga" }]);
  await done(d, "quagga");

  // The lead's run took the day past $2. Now nothing wakes, agents can't write, and the human is told once.
  says("zebroid", "@pike one more", d);
  await sleep(500);
  expect(runs(d, "pike").length).toBe(1);
  expect((await dz(d, ["post", "x"], { as: "pike" })).err).toContain("out of budget");
  expect((await dz(d, ["human", "--question", "still reachable"], { as: "pike" })).code).toBe(0);
  expect(d.db.query("SELECT count(*) AS n FROM messages WHERE channel = 'human' AND body LIKE 'Today''s spend cap is reached%'").get()).toEqual({ n: 1 });
});

test("schedules: a schedule that came due many times during downtime fires once", async () => {
  const d = await mk({ toml: `[dazzle]\nhuman = "kei"\n[defaults]\nharness = "command"\ncommand = "true"\n[lead]\nschedule = ["0 9 * * *", "0 18 * * *"]\n[[agent]]\npersona = "GOAL.md"\nschedule = ["*/5 * * * *"]\n` });
  const f = appliedFormula(d.db);
  const pending = () => d.db.query("SELECT agent FROM wakes WHERE reason = 'schedule' AND status = 'pending' ORDER BY agent").all();
  const at = (s: string) => new Date(s);

  fireSchedules(d.db, f, at("2026-12-24T08:00:00"), at("2026-12-24T08:04:00"));
  expect(pending()).toEqual([]); // nothing due in those four minutes
  fireSchedules(d.db, f, at("2026-12-24T08:04:00"), at("2026-12-24T08:05:00"));
  expect(pending()).toEqual([{ agent: "grevy" }]);
  fireSchedules(d.db, f, at("2026-12-21T08:05:00"), at("2026-12-24T08:06:00")); // three days down
  expect(pending()).toEqual([{ agent: "grevy" }, { agent: "quagga" }]);

  // One that never comes, applied before `apply` refused it, holds up nobody else's.
  d.db.run("DELETE FROM wakes");
  f.lead.schedule = ["0 0 31 2 *"];
  fireSchedules(d.db, f, at("2026-12-24T08:04:00"), at("2026-12-24T08:05:00"));
  expect(pending()).toEqual([{ agent: "grevy" }]);
});

test("wait blocks until something arrives, and never returns the same thing twice", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const ask = says("pike", "@zebroid which branch has the auth fix?", d);
  const waiting = dz(d, ["wait", "--thread", String(ask.id), "--timeout", "20s", "--json"], { as: "pike" });
  await sleep(400);
  const answer = says("zebroid", "zebroid/auth", d, ask.id);
  const got = await waiting;
  expect(got.json()).toMatchObject([{ id: answer.id, body: "zebroid/auth", thread_id: ask.id }]);

  // Already seen, so the next wait times out. A timeout is a clean exit with nothing.
  const again = await dz(d, ["wait", "--thread", String(ask.id), "--timeout", "0.3s", "--json"], { as: "pike" });
  expect(again.code).toBe(0);
  expect(again.json()).toEqual([]);
  // A reply that landed before the wait started is returned at once.
  says("zebroid", "and it is rebased", d, ask.id);
  expect((await dz(d, ["wait", "--thread", String(ask.id), "--timeout", "5s"], { as: "pike" })).out).toContain("and it is rebased");

  // Plain wait returns mentions, and a fired timer too; --mention only messages.
  d.db.run("INSERT INTO wakes (agent, reason, due_at) VALUES ('zebroid', 'timer', ?)", [new Date().toISOString()]);
  const mention = await dz(d, ["wait", "--mention", "--timeout", "5s"], { as: "zebroid" });
  expect(mention.out).toContain("@zebroid which branch has the auth fix?");
  expect(mention.out).not.toContain("timer");
  expect((await dz(d, ["wait", "--mention", "--timeout", "0.3s"], { as: "zebroid" })).out).toContain("Nothing arrived in 0.3s");
  expect((await dz(d, ["wait", "--timeout", "5s"], { as: "zebroid" })).out).toContain("The timer you set fired.");
  expect((await dz(d, ["wait", "--timeout", "0.3s", "--json"], { as: "zebroid" })).json()).toEqual([]);
});

test("a wait left behind by a run that is over ends, and takes no message from the next run", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const run = Number(d.db.run("INSERT INTO runs (agent, harness, started_at) VALUES ('zebroid', 'command', ?)", [new Date().toISOString()]).lastInsertRowid);
  const left = dz(d, ["wait", "--timeout", "20s"], { as: "zebroid", run });
  await sleep(400);
  d.db.run("UPDATE runs SET status = 'crashed' WHERE id = ?", [run]);
  says("pike", "@zebroid are you there?", d);
  const got = await left;
  expect([got.code, got.out]).toEqual([1, ""]);
  expect(got.err).toContain(`run ${run} is over`);
  expect((await dz(d, ["wait", "--timeout", "5s"], { as: "zebroid" })).out).toContain("are you there?");
});

test("push_messages: true and false decide for everyone, the lead or one agent; unset is on for Linux only", async () => {
  const args = async (conf: (extra: string) => string) => {
    const root = (await mk()).root, bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!/bin/sh
echo "$DAZZLE_AGENT $*" >> "${root}/args"
echo '{"type":"system","subtype":"init","session_id":"s1"}'
echo '{"type":"result","subtype":"success","total_cost_usd":0.01,"session_id":"s1","usage":{}}'
cat >/dev/null`, { mode: 0o755 });
    const d = await mk({ toml: `[dazzle]\nname = "t"\nhuman = "kei"\n${conf('workspace = "shared"\n')}`, agents: ["pike"] });
    post(d.db, { name: "kei", human: true }, { body: "@grevy @pike start" }); // it wakes the lead too
    up(d, { PATH: `${bin}:${process.env.PATH}` });
    for (const a of ["quagga", "grevy", "pike"]) expect(await done(d, a)).toMatchObject([{ status: "ok" }]);
    return Object.fromEntries(readFileSync(join(root, "args"), "utf8").trim().split("\n").map((l) => [l.split(" ")[0], l.includes("--input-format stream-json")]));
  };
  const agent = `[[agent]]\npersona = "GOAL.md"\n`, off = "push_messages = false\n", on = "push_messages = true\n", unset = process.platform === "linux";
  const got = await Promise.all([
    args((ws) => `[defaults]\n${ws}[lead]\n${off}${agent}`),
    args((ws) => `[defaults]\n${ws}${agent}${off}`),
    args((ws) => `[defaults]\n${ws}${off}[lead]\n${on}${agent}`),
  ]);
  expect(got).toEqual([
    { quagga: false, grevy: unset, pike: unset },
    { quagga: unset, grevy: false, pike: unset },
    { quagga: true, grevy: false, pike: false },
  ]);
});

test("a shown message is read if the agent did something after it, even if the supervisor sees all of it only later", async () => {
  const d = await mk({ toml: `[dazzle]\nname = "t"\nhuman = "kei"\n[defaults]\nworkspace = "shared"\npush_messages = true\n[lead]\nharness = "command"\ncommand = "true"\n`, agents: ["pike", "zebroid"] });
  const bin = join(d.root, "bin");
  mkdirSync(bin);
  // Run 1 is shown a message before it runs `dazzle sleep`, one after it, which it still acts on, and one as it ends.
  writeFileSync(join(bin, "claude"), `#!/bin/sh
back() { echo "{\\"type\\":\\"user\\",\\"timestamp\\":\\"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\\",\\"message\\":{\\"content\\":[{\\"type\\":\\"tool_result\\",\\"content\\":\\"$1\\"}]}}"; }
IFS= read -r prompt
echo '{"type":"system","subtype":"init","session_id":"s1"}'
if [ "$DAZZLE_RUN" = 1 ]; then
IFS= read -r before; IFS= read -r after; IFS= read -r last
${GATE}
back "a step"
printf '%s\\n' "$before"
dazzle sleep "Did what the message said." >/dev/null
sleep 1
back "Run 1 is ended."
printf '%s\\n' "$after"
back "one more step"
printf '%s\\n' "$last"
fi
echo '{"type":"result","subtype":"success","total_cost_usd":0.01,"session_id":"s1","usage":{}}'
cat >/dev/null`, { mode: 0o755 });
  const PATH = `${bin}:${process.env.PATH}`, input = () => readFileSync(paths(d.dir).run("pike", 1, "stdin"), "utf8");
  says("zebroid", "@pike start", d);
  const first = up(d, { PATH });
  await until(() => runs(d, "pike")[0]?.session_id, "pike's run to start");
  const ids = ["BEFORE", "AFTER", "LAST"].map((x) => post(d.db, { name: "kei", human: true }, { body: `@pike ${x}` }).id);
  await until(() => input().includes("LAST"), "the messages to be pushed");
  first.kill("SIGKILL");
  await first.exited;
  open(d);
  await until(() => existsSync(paths(d.dir).run("pike", 1, "exit")), "the run to end without a supervisor");
  up(d, { PATH });
  const [, next] = await done(d, "pike", 2);
  const readBy = (id: number) => (d.db.query("SELECT run_id FROM wakes WHERE agent = 'pike' AND source_msg = ?").get(id) as { run_id: number }).run_id;
  expect(ids.map(readBy)).toEqual([1, 1, next!.id]);
});

test("push_messages: the human's and the lead's messages reach a running Claude Code agent once; teammates' wait", async () => {
  // Teammates' wait a moment, for `dazzle wait` to return them first, and past ten in one run until the next.
  // A fake `claude` that, like the real one with --replay-user-messages, echoes each input line when
  // it shows it to the agent (held back while `hold` exists), and ends its turn when `finish` exists.
  const d = await mk({
    toml: `[dazzle]\nname = "t"\nhuman = "kei"\n[defaults]\nharness = "claude-code"\nworkspace = "shared"\npush_messages = true\n[lead]\nharness = "command"\ncommand = "true"\n`,
    agents: ["pike", "zebroid"],
  });
  const bin = join(d.root, "bin"), flag = (f: string) => join(d.dir, f);
  mkdirSync(bin);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
echo "$*" >> "${d.root}/args"
echo '{"type":"system","subtype":"init","session_id":"s1"}'
(until [ -f "${flag("finish")}" ]; do sleep 0.05; done; echo '{"type":"result","subtype":"success","total_cost_usd":0.01,"session_id":"s1","usage":{}}') &
while IFS= read -r line; do while [ -f "${flag("hold")}" ]; do sleep 0.05; done; printf '%s\\n' "$line"; done
wait`,
    { mode: 0o755 },
  );
  up(d, { PATH: `${bin}:${process.env.PATH}` });
  const human = { name: "kei", human: true };
  const wake = (msg: number) => d.db.query("SELECT status, run_id FROM wakes WHERE agent = 'pike' AND source_msg = ?").get(msg) as { status: string; run_id: number | null };
  const out = (id: number) => (existsSync(paths(d.dir).run("pike", id, "jsonl")) ? readFileSync(paths(d.dir).run("pike", id, "jsonl"), "utf8") : "");

  says("zebroid", "@pike start on the importer", d);
  const r1 = await until(() => runs(d, "pike").find((r) => r.session_id === "s1"), "pike's run to start");
  expect(readFileSync(join(d.root, "args"), "utf8")).toContain("--input-format stream-json --replay-user-messages");

  // The human's message is pushed, shown, and counts as read by this run. No second run starts.
  const stop = post(d.db, human, { body: "@pike stop: use the old parser instead" });
  await until(() => wake(stop.id).status === "taken", "the human's message to be shown");
  expect(wake(stop.id)).toEqual({ status: "taken", run_id: r1.id });
  expect(out(r1.id)).toContain(`[dazzle: message #${stop.id}]`);
  expect(out(r1.id)).toContain("@pike stop: use the old parser instead");

  // The lead's and a teammate's are pushed too, each saying how much it weighs. A system notice waits.
  const fromLead = says("quagga", "@pike and keep the tests green", d);
  const crash = log(d.db, "zebroid's run 9 crashed", ["pike"]);
  const fromMate = says("zebroid", "@pike fyi the CI is slow today", d);
  await until(() => wake(fromLead.id).status === "taken", "the lead's message to be shown");
  await until(() => wake(fromMate.id).status === "taken", "the teammate's message to be shown");
  expect(wake(fromMate.id).run_id).toBe(r1.id);
  expect(out(r1.id)).toMatch(/From quagga, the lead, in general, while you were working:.*Read it now and act on it/);
  expect(out(r1.id)).toMatch(/From zebroid, a teammate, in general, while you were working:.*It needn't stop your work/);
  expect(wake(crash)).toEqual({ status: "pending", run_id: null });

  // Past a run's limit teammates' messages wait as they would without push, and the footer counts them.
  const burst = Array.from({ length: 11 }, (_, i) => says("zebroid", `@pike note ${i}`, d));
  await until(() => wake(burst[8]!.id).status === "taken", "the last of ten to be shown");
  expect((await dz(d, ["whoami"], { as: "pike", run: r1.id })).out).toContain("3 new mentions (general, log)");
  expect(burst.slice(9).map((m) => wake(m.id))).toEqual([{ status: "pending", run_id: null }, { status: "pending", run_id: null }]);

  // Pushed, but shown only after the agent has slept: it won't act on it, so the next run is woken for it, and gets it once.
  writeFileSync(flag("hold"), "");
  const late = post(d.db, human, { body: "@pike one more thing: update the docs" });
  await until(() => wake(late.id).run_id === r1.id, "the late message to be pushed");
  expect((await dz(d, ["whoami"], { as: "pike", run: r1.id })).out).not.toContain("one more thing"); // pushed, so not in the footer as well
  // The file that lets the harness stop here is there only once the run has slept.
  const slept = () => existsSync(paths(d.dir).run("pike", r1.id, "slept"));
  expect((await dz(d, ["sleep", ""], { as: "pike" })).code).toBe(1);
  expect(slept()).toBe(false);
  expect((await dz(d, ["sleep", "Switched to the old parser."], { as: "pike" })).code).toBe(0);
  expect(slept()).toBe(true);
  rmSync(flag("hold"));
  await until(() => out(r1.id).includes("one more thing"), "the late message to be shown");
  writeFileSync(flag("finish"), "");
  const [, r2] = await done(d, "pike", 2);
  expect(runs(d, "pike").map((r) => r.status)).toEqual(["ok", "ok"]);
  expect([late.id, crash, burst[9]!.id].map(wake)).toEqual(Array(3).fill({ status: "taken", run_id: r2!.id }));
  expect(prompt(d, r2!)).toContain("one more thing: update the docs");
  expect(prompt(d, r2!)).toContain("@pike note 10");
  expect(prompt(d, r2!)).not.toContain(`#${fromMate.id} general · zebroid`);
  expect(prompt(d, r2!)).not.toContain(`#${stop.id} general · kei`); // shown in the first run, so not waiting again
  expect(existsSync(paths(d.dir).run("pike", r1.id, "fifo"))).toBe(false);

  // A live run killed from outside is a crash as before: what woke it is queued again, nothing is left running.
  rmSync(flag("finish"));
  const again = says("zebroid", "@pike next task", d);
  const r3 = await until(() => runs(d, "pike").find((r) => r.id > r2!.id && r.pid), "pike's third run");
  await until(() => out(r3.id).includes(`"type":"user"`), "the third run to read its prompt");
  process.kill(-r3.pid!, "SIGKILL"); // the whole process group, as an out-of-memory killer or a human would
  await until(() => runs(d, "pike").find((r) => r.id === r3.id && r.status === "crashed"), "the killed run to count as a crash");
  expect(wake(again.id)).toMatchObject({ status: "pending", run_id: null });
  expect(d.db.query("SELECT body FROM messages WHERE body LIKE ?").get(`pike's run ${r3.id} crashed (its process was killed)%`)).toBeTruthy();
  expect(Bun.spawnSync(["pgrep", "-f", paths(d.dir).run("pike", r3.id, "fifo")]).stdout.toString()).toBe("");
  expect(existsSync(paths(d.dir).run("pike", r3.id, "fifo"))).toBe(false);
  writeFileSync(flag("finish"), ""); // the supervisor tries again while other tests still run, and that run must end too
});

test("a live run ends, and loses nothing, when a part of its shell is broken", async () => {
  const d = await mk({
    toml: `[dazzle]\nname = "t"\nhuman = "kei"\n[defaults]\nharness = "claude-code"\nworkspace = "shared"\npush_messages = true\n[lead]\nharness = "command"\ncommand = "true"\n`,
    agents: ["pike", "zebroid", "saola"],
  });
  const bin = join(d.root, "bin");
  mkdirSync(bin);
  const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // Like the real one, this `claude` ends well and silently if it is given no prompt.
  tool("claude", `IFS= read -r line || exit 0
echo '{"type":"system","subtype":"init","session_id":"s1"}'
if [ "$DAZZLE_AGENT" = saola ]; then printf '{"type":"res'; cat >/dev/null; exit 1; fi
echo '{"type":"result","subtype":"success","total_cost_usd":0.01,"usage":{}}'
cat >/dev/null`);
  // pike's shell can't see that the turn is over; zebroid's can't read the prompt; saola's disk is full as its turn ends.
  tool("grep", `exit 127`);
  tool("tail", `case "$DAZZLE_AGENT $*" in zebroid*stdin) exit 127;; esac\nexec ${Bun.which("tail")} "$@"`);
  says("pike", "@zebroid look at the importer", d);
  says("zebroid", "@pike look at the parser", d);
  says("zebroid", "@saola look at the docs", d);
  // A run gets ten times this to read its prompt: time enough for a busy machine to start `claude`.
  up(d, { PATH: `${bin}:${process.env.PATH}`, DAZZLE_GRACE_MS: "600" });
  expect((await done(d, "pike"))[0]).toMatchObject({ status: "ok", exit_code: 0 });
  expect(readFileSync(paths(d.dir).log, "utf8")).toContain("(pike) was over but still open; closed its input");
  expect((await done(d, "saola"))[0]).toMatchObject({ status: "crashed", exit_code: 1 });
  expect((await done(d, "zebroid"))[0]).toMatchObject({ status: "crashed" });
  expect(d.db.query("SELECT status, run_id FROM wakes WHERE agent = 'zebroid'").all()).toEqual([{ status: "pending", run_id: null }]);
});

test("a run whose exit code could not be written is tried again", async () => {
  const d = await fake(ECHO);
  says("zebroid", "@pike do X", d);
  const id = Number(d.db.run("INSERT INTO runs (agent, harness, started_at) VALUES ('pike', 'command', ?)", [new Date().toISOString()]).lastInsertRowid);
  d.db.run("UPDATE wakes SET status = 'taken', run_id = ? WHERE agent = 'pike'", [id]);
  mkdirSync(join(paths(d.dir).run("pike", id, "exit"), ".."), { recursive: true });
  writeFileSync(paths(d.dir).run("pike", id, "exit"), "");
  up(d);
  expect(await done(d, "pike")).toMatchObject([{ status: "crashed", exit_code: null }]);
  expect(d.db.query("SELECT status FROM wakes WHERE agent = 'pike'").all()).toEqual([{ status: "pending" }]);
});

test("a live run's shell never cuts a message short, and leaves nothing behind however its harness ends", async () => {
  const d = await mk();
  const live = async (name: string, cmd: string, input: string) => {
    const f = (ext: string) => join(d.root, `${name}'s run.${ext}`);
    writeFileSync(f("stdin"), input);
    const child = spawn("/bin/sh", ["-c", liveShell(`${cmd} < ${shq(f("fifo"))}`, shq(f("stdin")), shq(f("fifo")), shq(f("jsonl")), shq(f("exit")), "^done")], { detached: true, stdio: "ignore" });
    const code = await until(() => existsSync(f("exit")) && readFileSync(f("exit"), "utf8").trim(), `${name}'s exit code`);
    await until(() => !Bun.spawnSync(["pgrep", "-g", String(child.pid)]).stdout.length, `${name}'s processes to end`);
    expect(readdirSync(d.root).filter((x) => x.includes(".fifo"))).toEqual([]);
    return { code, out: readFileSync(f("jsonl"), "utf8") };
  };
  // The turn ends while a message bigger than a pipe holds is half delivered, and the harness reads on only later.
  const long = await live("slow", `sh -c 'read -r l; echo done; sleep 1; wc -lc; exit 3'`, `prompt\n${"x".repeat(200_000)}\n`);
  expect(long.code).toBe("3");
  expect(["0 0", "1 200001"]).toContain(long.out.replace("done", "").trim().replace(/\s+/g, " "));
  // A harness that is missing, or gone before it read its prompt, is a race with everything that feeds it.
  for (let i = 0; i < 6; i++) expect((await live(`gone${i}`, i % 2 ? "no-such-harness" : "false", "prompt\n")).code).toBe(i % 2 ? "127" : "1");
});

// With little memory to spare there are no standbys.
const standbyTest = test.skipIf(freemem() < totalmem() / 3);

async function withStandbys() {
  const d = await mk({
    toml: `[dazzle]\nname = "t"\nhuman = "kei"\n[defaults]\nharness = "claude-code"\nworkspace = "shared"\npush_messages = true\n[lead]\nharness = "command"\ncommand = "true"\n`,
    agents: ["pike", "ana", "bo", "cy"],
  });
  // Like the real one: answers a control request, says nothing until its prompt, and ends well and silently if it gets none.
  // With a file named `broken` it fails on a prompt that comes after a control request.
  const bin = join(d.root, "bin"), conf = join(d.root, "conf"), sessions = join(conf, "projects", d.root.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(bin);
  mkdirSync(sessions, { recursive: true });
  symlinkSync(join(bin, TESTED[0]!), join(bin, "claude"));
  writeFileSync(join(conf, ".claude.json"), "{}");
  writeFileSync(
    join(bin, TESTED[0]!),
    `#!/bin/sh
while IFS= read -r line; do case "$line" in
  *control_request*) asked=1; echo '{"type":"note"}' >> "${sessions}/s1.jsonl"; echo '{"type":"control_response"}';;
  *) [ "$asked" ] && [ -e "${conf}/broken" ] && exit 3
    echo '{"type":"system","subtype":"init","session_id":"s1"}'
    echo '{"type":"assistant","message":{"content":[],"usage":{"input_tokens":9}}}'
    echo "{\\"uuid\\":\\"$$\\"}" >> "${sessions}/s1.jsonl"
    dazzle post -c general "run $DAZZLE_RUN by $$" >/dev/null
    echo '{"type":"result","subtype":"success","total_cost_usd":0.01,"session_id":"s1","usage":{}}';;
esac; done`,
    { mode: 0o755 },
  );
  const start = (ms = 300_000) => up(d, { PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: conf, DAZZLE_STANDBY_MS: String(ms) });
  const file = (id: number, ext: string) => paths(d.dir).run("pike", id, ext);
  const standby = (id: number) => until(() => existsSync(file(id, "jsonl")) && readFileSync(file(id, "jsonl"), "utf8").includes("control_response"), `standby ${id}`);
  const gone = (id: number) => until(() => !Bun.spawnSync(["pgrep", "-f", file(id, "jsonl")]).stdout.length && !existsSync(file(id, "stdin")), `standby ${id} to end`);
  const wake = async (n: number) => (says("quagga", "@pike go on", d), (await done(d, "pike", n)).at(-1)!);
  return { d, conf, sessions, start, file, standby, gone, wake };
}

standbyTest("a standby takes over an agent's next wake, unseen until then, and is never used once anything it read has changed", async () => {
  const { d, conf, sessions, start, file, standby, gone, wake } = await withStandbys();
  const sup = start(10_000);
  expect((await wake(1)).id).toBe(1);

  // Unused, it is no run. Used, it is an ordinary one, with the number it was started with.
  await standby(2);
  expect(runs(d, "pike").length).toBe(1);
  expect(roster(d.db).find((r) => r.name === "pike")).toMatchObject({ run: null, runs: 1 });
  expect((await dz(d, ["transcript", "2"])).err).toContain("no run with ID 2");
  expect(await wake(2)).toMatchObject({ id: 2, status: "ok", exit_code: 0, session_id: "s1" });
  expect(d.db.query("SELECT run_id FROM messages WHERE body LIKE 'run 2 by %'").get()).toEqual({ run_id: 2 });

  // What a supervisor that was killed has left is not used, and goes by itself.
  await standby(3);
  sup.kill("SIGKILL");
  await sup.exited;
  start();
  expect((await wake(3)).id).toBe(4);

  // Frozen, a setting changed, a turn added to the session by hand, a cleared session: a new process, and its number is skipped.
  const changes = [
    () => Bun.spawnSync(["pkill", "-STOP", "-f", file(5, "slept")]),
    () => writeFileSync(join(conf, "settings.json"), "{}"),
    () => writeFileSync(join(sessions, "s1.jsonl"), `{"uuid":"by-hand"}\n`, { flag: "a" }),
    () => dz(d, ["fresh", "pike", "start over"]),
  ];
  for (const [i, change] of changes.entries()) {
    await standby(5 + 2 * i);
    await change();
    expect((await wake(4 + i)).id).toBe(6 + 2 * i);
    await gone(5 + 2 * i);
  }

  // Nothing is left when dazzle is paused, or the agent retired.
  await standby(13);
  writeFileSync(paths(d.dir).paused, "");
  await gone(13);
  rmSync(paths(d.dir).paused);
  expect((await wake(8)).id).toBe(14);
  await standby(15);
  await dz(d, ["retire", "pike", "done"]);
  await gone(15);
  expect(runs(d, "pike").every((r) => r.status === "ok")).toBe(true);
  await gone(3);
});

standbyTest("a standby that fails its run is the last and costs no pause, and no more than three wait", async () => {
  const { d, conf, start, standby, gone, wake } = await withStandbys();
  // A new process does the failed run's work at once, in the same session, though no session was reported.
  writeFileSync(join(conf, "broken"), "");
  start();
  await wake(1);
  await standby(2);
  await wake(3);
  await wake(4);
  const all = runs(d, "pike"), log = readFileSync(paths(d.dir).log, "utf8");
  expect(all.map((r) => `${r.status} ${r.session_id}`)).toEqual(["ok s1", "crashed s1", "ok s1", "ok s1"]);
  expect(Date.parse(all[2]!.started_at) - Date.parse(all[1]!.ended_at!)).toBeLessThan(5000);
  expect(log).toContain(`run ${all[2]!.id} (pike) started, resuming its session: mention`);
  expect(log.split("no more standbys").length).toBe(2);
  expect(d.db.query("SELECT count(*) AS n FROM messages WHERE body LIKE 'run % by %'").get()).toEqual({ n: 3 });
  await dz(d, ["down"]);

  // At most three wait, the newest, until the supervisor stops.
  start();
  const oldest = (await wake(5)).id + 1;
  await standby(oldest);
  const agents = dirname(paths(d.dir).agent("pike"));
  const waiting = () => [...new Bun.Glob("*/runs/*.stdin").scanSync(agents)].filter((f) => !d.db.query("SELECT 1 FROM runs WHERE id = ?").get(parseInt(basename(f)))).map((f) => f.split("/")[0]).sort().join(" ");
  for (const a of ["ana", "bo", "cy"]) {
    says("quagga", `@${a} go on`, d);
    await done(d, a);
    await until(() => waiting().includes(a), `${a}'s standby`);
  }
  await gone(oldest);
  expect(waiting()).toBe("ana bo cy");
  await dz(d, ["down"]);
  await until(() => !waiting(), "all standbys to go");
});
