// Noticing at once. The waits here are far longer than the tests allow, so whatever ends one sooner was noticed.
import { afterAll, expect, setDefaultTimeout, test as serial } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { openDb } from "../src/db";
import { paths } from "../src/dir";
import { changed, nudge } from "../src/notice";
import { cleanup, done, dz, fake, GATE, mk, open, runs, says, sleep, stopSupervisors, until, up } from "./helpers";

setDefaultTimeout(120_000);
const test = serial.concurrent;
afterAll(stopSupervisors);
afterAll(cleanup);

const SLOW = { DAZZLE_TICK_MS: "100000" };
/** How long `f` takes, from before it is called: on a busy machine even starting a wait can take hundreds of ms. */
const took = async (f: () => Promise<unknown>) => {
  const t0 = performance.now();
  await f();
  return performance.now() - t0;
};

test("the supervisor acts on a post, a run's end, a resume, a timer and a stop without waiting for its tick", async () => {
  const d = await fake(GATE);
  const s = up(d, SLOW);
  await sleep(1500); // past its first ticks
  const t0 = Date.now();
  says("zebroid", "@pike one", d);
  await until(() => runs(d, "pike")[0]?.pid, "a run for the post");
  says("zebroid", "@pike two", d); // for the next run
  await sleep(300);
  expect(runs(d, "pike").length).toBe(1);
  open(d);
  await done(d, "pike", 2);

  await dz(d, ["pause"]);
  says("zebroid", "@pike three", d);
  await sleep(300);
  expect(runs(d, "pike").length).toBe(2);
  await dz(d, ["resume"]);
  await done(d, "pike", 3);

  const due = Date.now() + 1000;
  d.db.run("INSERT INTO wakes (agent, reason, due_at) VALUES ('pike', 'timer', ?)", [new Date(due).toISOString()]);
  const [, , , timed] = await done(d, "pike", 4);
  expect(Date.parse(timed!.started_at)).toBeGreaterThanOrEqual(due);

  s.kill("SIGTERM");
  await s.exited;
  expect(Date.now() - t0).toBeLessThan(50_000);
});

test("writes that keep coming put off neither the look at the runs' output nor a post's run", async () => {
  const d = await fake(GATE, { extra: "max_agents = 12" });
  says("zebroid", "@pike go", d);
  up(d, { DAZZLE_TICK_MS: "1000" });
  const [run] = await until(() => (runs(d, "pike")[0]?.pid ? runs(d, "pike") : null), "the run to start");
  const writes = setInterval(() => d.db.run("INSERT INTO meta (key, value) VALUES ('x', 1) ON CONFLICT DO UPDATE SET value = value + 1"), 100);
  says("pike", "@zebroid go", d);
  await until(() => runs(d, "zebroid")[0]?.pid, "a run for the post");
  process.kill(-run!.pid!, "SIGKILL"); // its shell with it, so nobody says that it is over
  expect((await done(d, "pike"))[0]!.status).toBe("crashed");
  clearInterval(writes);
  open(d);
});

test("a stop that arrives while the supervisor is starting is not left for its tick", async () => {
  const d = await fake(GATE);
  const s = up(d, SLOW);
  while (!existsSync(paths(d.dir).pid)) await sleep(1);
  s.kill("SIGTERM");
  expect(await took(() => s.exited)).toBeLessThan(50_000);
  expect(s.exitCode).toBe(0); // it stopped by itself, not killed by the signal
});

test("an exit file that is still empty is not read as a good end", async () => {
  // The run's own shell writes the file a moment after making it. Here that moment is long.
  const d = await fake(`: > "$DAZZLE_DIR/state/agents/pike/runs/$DAZZLE_RUN.exit"\n${GATE}\nexit 3`);
  says("zebroid", "@pike go", d);
  up(d);
  await until(() => runs(d, "pike")[0]?.pid, "the run to start");
  await sleep(500);
  expect(runs(d, "pike")[0]!.status).toBe("running");
  open(d);
  expect((await done(d, "pike"))[0]).toMatchObject({ status: "crashed", exit_code: 3 });
});

test("a wait ends on another process's write or a nudge, not on its own; writes close together end it once", async () => {
  const { dir, db } = await mk({ agents: ["pike"] });
  const mine = openDb(paths(dir).db);
  await changed(dir, mine, 100_000); // the first ends at once
  const write = (h: typeof db) => h.run("INSERT INTO meta (key, value) VALUES ('x', 1) ON CONFLICT DO UPDATE SET value = value + 1");

  write(mine);
  expect(await took(() => changed(dir, mine, 600))).toBeGreaterThanOrEqual(600);
  setTimeout(() => write(db), 400);
  expect(await took(() => changed(dir, mine, 100_000))).toBeLessThan(50_000);
  setTimeout(() => nudge(dir), 400);
  expect(await took(() => changed(dir, mine, 100_000))).toBeLessThan(50_000);
  write(db); // between two waits
  expect(await took(() => changed(dir, mine, 100_000))).toBeLessThan(50_000);

  let ends = 0;
  const writes = setInterval(() => write(db), 5);
  for (const t0 = performance.now(); performance.now() - t0 < 1000; ends++) await changed(dir, mine, 100_000);
  clearInterval(writes);
  expect(ends).toBeLessThanOrEqual(21); // once in 50 ms at most
});

test("without a folder to watch a wait lasts as long as it was given", async () => {
  const { dir, db } = await mk();
  await changed(dir, db, 100);
  rmSync(paths(dir).state, { recursive: true });
  await changed(dir, db, 100); // the board reads differently, or not at all, from here on
  const ms = await took(() => changed(dir, db, 500));
  expect(ms).toBeGreaterThanOrEqual(500);
  expect(ms).toBeLessThan(50_000);
});
