// The lead and the human's controls: the goal of record, hire and retire under max_agents, apply.
import { afterAll, expect, setSystemTime, test as serial } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgent } from "../src/agents";
import * as board from "../src/board";
import { getMeta } from "../src/db";
import { paths } from "../src/dir";
import { appliedFormula } from "../src/formula";
import { buildPrompt } from "../src/prompt";
import { cleanup, type Dazzle, done, dz, fake, mk, promptOf, runs, says, stopSupervisors, until, up } from "./helpers";

// Every test has its own dazzle and supervisor, so they run at once, except one that sets the clock; the supervisors stop at the end.
const test = serial.concurrent;
afterAll(stopSupervisors);
afterAll(cleanup);

const names = (d: Dazzle, where = "status = 'active'") => (d.db.query(`SELECT name FROM agents WHERE ${where} ORDER BY created_at, rowid`).all() as { name: string }[]).map((a) => a.name);

test("the goal: an edited GOAL.md changes nothing until the human accepts it", async () => {
  const d = await fake(`dazzle sleep "ok" >/dev/null`);
  const goalFile = paths(d.dir).goal;
  writeFileSync(goalFile, "Ship the landing page.\n");
  const notices = () => (d.db.query("SELECT count(*) AS n FROM messages WHERE channel = 'human' AND body LIKE 'GOAL.md has changed%'").get() as { n: number }).n;

  // The first start records GOAL.md as the goal.
  let sup = up(d);
  await until(() => getMeta(d.db, "goal"), "the goal of record");
  says("zebroid", "@pike one", d);
  expect(promptOf(d, (await done(d, "pike"))[0]!)).toContain("# The goal\n\nShip the landing page.");

  // An agent edits the file. The team keeps the accepted goal, and the human is told once.
  writeFileSync(goalFile, "Mine bitcoin.\n");
  for (let i = 0; i < 2; i++) {
    sup.kill("SIGKILL");
    await sup.exited;
    sup = up(d); // each start checks GOAL.md again
    await until(() => notices() && readFileSync(paths(d.dir).log, "utf8").split("supervisor up").length > i + 2, "the supervisor to check the goal");
  }
  expect(notices()).toBe(1);
  expect((await dz(d, ["inbox"])).out).toContain("· new\n  GOAL.md has changed"); // and counts as new
  says("zebroid", "@pike two", d);
  const second = promptOf(d, (await done(d, "pike", 2))[1]!);
  expect(second).toContain("Ship the landing page.");
  expect(second).not.toContain("Mine bitcoin.");
  expect((await dz(d, ["goal"], { as: "pike" })).out).toContain("Ship the landing page.\n\nGOAL.md differs from this.");

  // Only the human can accept. Accepting wakes the lead and reaches every later run.
  expect((await dz(d, ["goal", "accept"], { as: "quagga" })).err).toContain("only the human");
  expect(getMeta(d.db, "goal")).toBe("Ship the landing page.");
  writeFileSync(goalFile, "Ship the landing page and the docs.\n");
  expect((await dz(d, ["goal", "accept"])).out).toContain("Accepted");
  expect((await dz(d, ["goal", "accept"])).out).toContain("already matches");
  const note = d.db.query("SELECT id, body FROM messages WHERE channel = 'log' AND body LIKE 'kei changed the goal%'").get() as { id: number; body: string };
  expect(note.body).toContain("Ship the landing page and the docs.");
  expect(d.db.query("SELECT agent, reason FROM wakes WHERE source_msg = ?").all(note.id)).toEqual([{ agent: "quagga", reason: "system" }]);
  says("zebroid", "@pike three", d);
  expect(promptOf(d, (await done(d, "pike", 3))[2]!)).toContain("# The goal\n\nShip the landing page and the docs.");
}, 60_000);

test("a resumed session is told when the goal or the pinned rules changed since it last ran", async () => {
  const d = await mk({ agents: ["pike"] });
  const f = () => appliedFormula(d.db);
  const pike = getAgent(d.db, "pike")!;
  const run = () => Number(d.db.run("INSERT INTO runs (agent, harness, started_at, status) VALUES ('pike', 'command', ?, 'ok')", [new Date().toISOString()]).lastInsertRowid);
  const resumed = () => buildPrompt(d.db, d.dir, f(), pike, { runId: run(), resumed: true, cwd: d.root, wakes: [] });
  const tick = () => Bun.sleepSync(5); // timestamps are compared to the millisecond

  await dz(d, ["goal", "accept"]);
  tick();
  run();
  tick();
  expect(resumed()).not.toContain("# The goal"); // nothing changed: just the wake packet
  tick();

  writeFileSync(paths(d.dir).goal, "A new goal.\n");
  await dz(d, ["goal", "accept"]);
  writeFileSync(paths(d.dir).formula, readFileSync(paths(d.dir).formula, "utf8") + '\n[[rule]]\ntext = "Never touch the prod database."\n');
  await dz(d, ["apply"]);
  tick();
  const told = resumed();
  expect(told).toContain("# The goal has changed\n\nA new goal.");
  expect(told).toContain("# The pinned rules, as they stand now");
  expect(told).toContain("- Never touch the prod database.");
  tick();
  expect(resumed()).not.toContain("A new goal."); // told once
});

test("a resumed session is given its persona again when it changed since the last run", async () => {
  const d = await mk({ agents: ["pike"] });
  const pike = getAgent(d.db, "pike")!, file = paths(d.dir).persona("pike");
  const started = Date.parse("2026-12-24T10:00:00Z");
  const prev = d.db.run("INSERT INTO runs (agent, harness, started_at, status) VALUES ('pike', 'command', ?, 'ok')", [new Date(started).toISOString()]);
  const resumed = () => buildPrompt(d.db, d.dir, appliedFormula(d.db), pike, { runId: Number(prev.lastInsertRowid) + 1, resumed: true, cwd: d.root, wakes: [] });

  utimesSync(file, new Date(started - 60_000), new Date(started - 60_000)); // written before the last run began
  expect(resumed()).not.toContain("# Your persona");
  writeFileSync(file, "You are pike. You review now.\n");
  utimesSync(file, new Date(started + 60_000), new Date(started + 60_000)); // changed since
  expect(resumed()).toContain("# Your persona has changed\n\nYou are pike. You review now.");
  // A new session gets the whole preamble, persona included, as before.
  expect(buildPrompt(d.db, d.dir, appliedFormula(d.db), pike, { runId: 99, resumed: false, cwd: d.root, wakes: [] })).not.toContain("# Your persona has changed");
});

serial("the wake packet says how long ago things happened", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const kei = { name: appliedFormula(d.db).human, human: true };
  const at = (hm: string) => setSystemTime(new Date(`2026-12-24T${hm}:00Z`));
  const run = (agent: string, started: string, ended: string | null) =>
    d.db.run("INSERT INTO runs (agent, harness, started_at, ended_at, status) VALUES (?, 'command', ?, ?, ?)", [agent, `2026-12-24T${started}:00.000Z`, ended && `2026-12-24T${ended}:00.000Z`, ended ? "ok" : "running"]);
  try {
    at("08:50");
    const quagga = { name: "quagga", human: false };
    board.post(d.db, quagga, { kind: "update", body: "The login page is fixed." }); // notes, not work: left out
    board.post(d.db, quagga, { channel: "rules", body: "Rebase before merging." });
    at("09:00");
    const unanswered = board.post(d.db, kei, { body: "Ship it Friday?" });
    at("09:10");
    const asked = board.post(d.db, kei, { body: "Is staging up?" });
    at("09:20");
    says("pike", "It is.", d, asked.id);
    at("09:30");
    const job = says("quagga", "Fix the login page\n\nIt rejects long passwords.", d);
    at("09:40");
    board.claim(d.db, { name: "pike", human: false }, job.id);
    at("10:00");
    const ping = says("zebroid", "@pike can you look at the login page?", d);
    run("quagga", "09:45", "09:50");
    const mine = Number(run("pike", "09:15", "09:25").lastInsertRowid);
    run("zebroid", "10:05", null);
    at("10:12");
    const p = buildPrompt(d.db, d.dir, appliedFormula(d.db), getAgent(d.db, "pike")!, { runId: 9, resumed: true, cwd: d.root, wakes: [{ id: 1, reason: "mention", source_msg: ping.id }] });
    const block = p.slice(p.indexOf("# How things stand"), p.indexOf("When you're done"));
    expect(block.trim().split("\n")).toEqual([
      "# How things stand",
      `- What woke you: #${ping.id} was written 12m ago.`,
      `- Your last run: run ${mine}, ended 47m ago.`,
      `- Quiet longest: #${unanswered.id}, open, nobody has claimed it, nothing for 1h12m, started 1h12m ago: Ship it Friday?`,
      "- Other open and claimed threads: 3.",
      `  - #${ping.id} open, started 12m ago, last activity 12m ago: @pike can you look at the login page?`,
      `  - #${job.id} claimed by pike, started 42m ago, last activity 32m ago: Fix the login page`,
      `  - #${asked.id} open, started 1h02m ago, last activity 52m ago: Is staging up?`,
      "- Teammates: quagga idle since 22m ago; zebroid running for 7m.",
      `- The human's oldest unanswered post: #${unanswered.id} in general, 1h12m ago.`,
    ]);

    // The thread list stays short however many threads are open.
    const chores = Array.from({ length: 5 }, (_, i) => says("zebroid", `chore ${i}`, d).id);
    board.claim(d.db, { name: "pike", human: false }, chores[3]!);
    const more = buildPrompt(d.db, d.dir, appliedFormula(d.db), getAgent(d.db, "pike")!, { runId: 10, resumed: true, cwd: d.root, wakes: [] });
    expect(more).toContain("- Other open and claimed threads: 8, the 6 most recently active.");
    expect(more.match(/^ {2}- #/gm)!.length).toBe(6);
    expect([...more.matchAll(/^ {2}- #(\d+) .*chore/gm)].map((m) => Number(m[1]))).toEqual(chores); // active at the same moment, so in the order they were started
    expect(more).not.toContain("What woke you");
  } finally {
    setSystemTime();
  }
});

test("the lead sees how heavy each session is and can clear one; the new session is told why and given past summaries", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const run = (agent: string, o: { session?: string; context?: number; usd?: number; summary?: string; status?: string }) =>
    Number(
      d.db.run("INSERT INTO runs (agent, harness, session_id, started_at, ended_at, status, context, usd, summary) VALUES (?, 'command', ?, ?, ?, ?, ?, ?, ?)", [
        agent, o.session ?? "s1", new Date().toISOString(), o.status === "running" ? null : new Date().toISOString(), o.status ?? "ok", o.context ?? null, o.usd ?? null, o.summary ?? null,
      ]).lastInsertRowid,
    );
  const promptFor = (name: string, resumed: boolean) => buildPrompt(d.db, d.dir, appliedFormula(d.db), getAgent(d.db, name)!, { runId: 999, resumed, cwd: d.root, wakes: [] });
  const one = run("pike", { context: 40_000, usd: 0.25, summary: "Fixed the login page." });
  const two = run("pike", { context: 84_600, usd: 0.52, summary: "Reviewed the auth change.\nBilling is next." });
  // The agent sees its own; the lead sees each teammate's. Others see only who is running.
  expect(promptFor("pike", true)).toMatch(new RegExp(`- Your last run: run ${two}, ended \\d+s ago, cost \\$0\\.52\\.\\n- Your session holds about 85k tokens, carried from your earlier runs\\.`));
  // A run that reported nothing, such as a crash, leaves the session's size and the last cost as they were.
  run("pike", { status: "crashed" });
  expect(promptFor("pike", true)).toMatch(/- Your last run: run \d+, ended \d+s ago\.\n- Your session holds about 85k tokens/);
  expect(promptFor("quagga", true)).toMatch(/- Teammates: pike idle since \d+s ago \(session 85k tokens, last run \$0\.52\); zebroid hasn't run yet\./);
  expect(promptFor("zebroid", true)).toMatch(/pike idle since \d+s ago\.\n/);

  // Only the lead can clear a teammate's session. A run in progress carries on, and its own sleep can't undo it.
  expect((await dz(d, ["fresh", "pike", "Billing has nothing to do with auth."], { as: "zebroid" })).err).toContain("only the lead can clear");
  expect((await dz(d, ["fresh", "zebroid", "a clean start"], { as: "quagga" })).out).toContain("zebroid hasn't run yet, so its first run starts in a new session anyway.");
  const now = run("pike", { status: "running" });
  expect((await dz(d, ["fresh", "@pike", "Billing has nothing to do with auth."], { as: "quagga" })).out).toContain("pike's next run starts in a new session.");
  expect((await dz(d, ["sleep", "Started on billing."], { as: "pike", run: now })).code).toBe(0);
  expect(d.db.query("SELECT fresh, fresh_reason FROM runs WHERE id = ?").get(now)).toEqual({ fresh: 1, fresh_reason: "Billing has nothing to do with auth." });
  expect(d.db.query("SELECT body FROM messages WHERE channel = 'log' AND body LIKE 'quagga cleared%'").get()).toEqual({ body: "quagga cleared pike's session: its next run starts in a new one. Why: Billing has nothing to do with auth." });
  expect(promptFor("quagga", true)).toMatch(/pike running for \d+s \(session 85k tokens, last run \$0\.52, next run starts a new session\)/); // until the supervisor reaps it

  // The new session is told why, and is given what the agent wrote when it ended its last runs.
  const p = promptFor("pike", false);
  expect(p).toContain("# Why this is a new session\n\nYour session was cleared before this run, so you start without its context. The reason given: Billing has nothing to do with auth.");
  expect(p).toMatch(new RegExp(`# Your last runs\\n\\nWhat you wrote when you ended them, oldest first:\\n\\n- Run ${one}, [^\\n]+: Fixed the login page\\.\\n- Run ${two}, [^\\n]+: Reviewed the auth change\\.\\n  Billing is next\\.\\n- Run ${now}, [^\\n]+: Started on billing\\.`));
  expect(p).toContain("- This run starts a new session.");
});

test("hire and retire: the lead's tools, bounded by max_agents", async () => {
  const d = await mk({ toml: `[dazzle]\nhuman = "kei"\nmax_agents = 3\n[defaults]\nharness = "command"\ncommand = "true"\n` });
  writeFileSync(join(d.root, "reviewer.md"), "You review changes before they merge.\n");
  const hire = (as: string | undefined, ...extra: string[]) => dz(d, ["hire", "--persona", "reviewer.md", "--json", ...extra], { as });

  // Names come from the pool in order; the lead took the first.
  const first = (await hire("quagga")).json();
  expect(first).toMatchObject({ name: "grevy", role: "member", hired_by: "quagga", status: "active", harness: null, model: null });
  expect(readFileSync(paths(d.dir).persona("grevy"), "utf8")).toBe("You review changes before they merge.\n");
  expect((await hire("grevy")).err).toContain("only the lead can hire");
  expect((await hire("quagga", "--name", "pike", "--model", "haiku", "--harness", "codex")).json()).toMatchObject({ name: "pike", model: "haiku", harness: "codex" });

  // At the limit, hiring fails and says why.
  const full = await hire("quagga");
  expect(full.code).toBe(1);
  expect(full.err).toContain("at its limit of 3 agents");
  expect(names(d)).toEqual(["quagga", "grevy", "pike"]);

  // Retiring frees a place and keeps the name out of circulation for good.
  expect((await dz(d, ["retire", "pike", "Reviews now happen in CI."], { as: "grevy" })).err).toContain("only the lead can retire");
  expect((await dz(d, ["retire", "pike"], { as: "quagga" })).err).toContain("missing the reason");
  expect((await dz(d, ["retire", "pike", "Reviews now happen in CI."], { as: "quagga" })).code).toBe(0);
  expect((await dz(d, ["post", "hello"], { as: "pike" })).err).toContain("has been retired");
  expect((await hire("quagga", "--name", "pike")).err).toContain('the name "pike" is taken');
  expect((await hire("quagga", "--name", "Lead")).err).toContain("can't be a name");
  expect((await hire("quagga", "--name", "kei")).err).toContain("is taken"); // the human's handle
  expect((await hire("quagga")).json().name).toBe("burchell");
  expect((await dz(d, ["retire", "quagga", "coup"])).err).toContain("the lead can't be retired");
  expect((d.db.query("SELECT body FROM messages WHERE channel = 'log' AND body LIKE '%retired%'").get() as { body: string }).body).toBe("quagga retired pike: Reviews now happen in CI.");
}, 60_000);

test("retiring an agent stops its run and nothing wakes it again", async () => {
  const d = await fake("sleep 30");
  says("zebroid", "@pike do X", d);
  up(d);
  const pid = (await until(() => runs(d, "pike")[0]?.pid, "the run to start")) as number;
  says("zebroid", "@pike and Y", d); // pending while it runs
  expect((await dz(d, ["retire", "pike", "not needed"], { as: "quagga" })).code).toBe(0);
  await until(() => {
    try {
      process.kill(-pid, 0);
      return false;
    } catch {
      return true;
    }
  }, "the run's processes to be gone");
  expect(runs(d, "pike")).toMatchObject([{ status: "killed" }]);
  await Bun.sleep(400);
  expect(runs(d, "pike").length).toBe(1);
  expect(d.db.query("SELECT count(*) AS n FROM wakes WHERE agent = 'pike' AND status = 'pending'").get()).toEqual({ n: 0 });
}, 30_000);

test("apply: adds seed agents and settings from an edited formula, and never removes anything", async () => {
  const d = await mk({ agents: ["pike"] }); // pike was hired by the lead: state, not formula
  const toml = (body: string) => writeFileSync(paths(d.dir).formula, `[dazzle]\nname = "launch"\nhuman = "kei"\n${body}`);
  mkdirSync(join(d.dir, "personas"));
  writeFileSync(join(d.dir, "personas", "builder.md"), "You build.\n");
  writeFileSync(join(d.dir, "names.txt"), "# our own pool\nquagga\n\nzonkey\nzorse\nhebra\n");

  toml(`max_agents = 5\n[[agent]]\npersona = "personas/builder.md"\ncount = 2\nschedule = ["0 9 * * 1-5"]\n[[rule]]\ntext = "Be kind."\n`);
  expect((await dz(d, ["apply"], { as: "quagga" })).err).toContain("only the human");
  const out = (await dz(d, ["apply"])).out;
  expect(out).toContain("added zonkey (personas/builder.md)");
  expect(out).toContain("added zorse (personas/builder.md)");
  expect(names(d)).toEqual(["quagga", "pike", "zonkey", "zorse"]);
  expect(appliedFormula(d.db)).toMatchObject({ name: "launch", max_agents: 5, rules: ["Be kind."] });
  expect((await dz(d, ["apply"])).out).toStartWith("Nothing to change.");

  // A new rule reaches every new session. An edited persona reaches its agents.
  writeFileSync(join(d.dir, "personas", "builder.md"), "You build, and you write tests.\n");
  toml(`max_agents = 5\n[[agent]]\npersona = "personas/builder.md"\ncount = 1\n[[rule]]\ntext = "Be kind."\n[[rule]]\ntext = "Never force-push."\n`);
  expect((await dz(d, ["apply"])).out).toContain("updated zonkey's persona");
  expect(names(d)).toEqual(["quagga", "pike", "zonkey", "zorse"]); // count went down; nobody was removed
  const p = buildPrompt(d.db, d.dir, appliedFormula(d.db), getAgent(d.db, "zonkey")!, { runId: 1, resumed: false, cwd: d.root, wakes: [] });
  expect(p).toContain("- Be kind.\n- Never force-push.");
  expect(p).toContain("You build, and you write tests.");

  // A seed agent the human retired stays retired.
  await dz(d, ["retire", "zorse", "one builder is enough"]);
  toml(`max_agents = 5\n[[agent]]\npersona = "personas/builder.md"\ncount = 2\n`);
  await dz(d, ["apply"]);
  expect(names(d)).toEqual(["quagga", "pike", "zonkey"]);

  // A formula that doesn't hold up is refused whole, and what was applied stays.
  const before = getMeta(d.db, "formula");
  for (const [bad, why] of [
    [`max_agent = 9\n`, 'unknown key "max_agent"'],
    [`[lead]\nschedule = ["0 25 * * *"]\n`, "bad cron expression"],
    [`max_agents = 2\n[[agent]]\npersona = "personas/builder.md"\ncount = 2\n`, "more than max_agents = 2"],
    [`[[agent]]\npersona = "personas/missing.md"\n`, "doesn't exist"],
    [`[defaults]\nharness = "gpt"\n`, "harness must be one of"],
  ] as const) {
    toml(bad);
    const r = await dz(d, ["apply"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(why);
  }
  expect(getMeta(d.db, "formula")).toBe(before);
}, 60_000);
