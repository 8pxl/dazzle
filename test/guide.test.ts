// The member guide is the contract for the agent-facing CLI, so every `sh` example in it is run
// here, in order, against a real board. If the guide and the CLI drift apart, this fails.
import { afterAll, expect, test as serial } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as board from "../src/board";
import { paths } from "../src/dir";
import { agentEnv, CLI, cleanup, type Dazzle, dz, mk, until } from "./helpers";

afterAll(cleanup);
// Every test has its own dazzle, so they run at once.
const test = serial.concurrent;

const guide = readFileSync(join(import.meta.dir, "..", "src", "guide", "member.md"), "utf8");
const blocks = [...guide.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]!.replace(/^ {2}/gm, ""));
const says = (d: Dazzle, name: string, body: string, replyTo?: number) => board.post(d.db, { name, human: false }, { body, replyTo });

/** Run one example as an agent, with `dazzle` on the PATH like an agent would have. Nothing else is assumed: no jq. */
async function sh(d: Dazzle, as: string, code: string, vars: Record<string, string | number>) {
  const bin = join(d.root, "bin");
  const proc = Bun.spawn(["sh", "-e", "-c", code], {
    cwd: d.root,
    env: { ...process.env, ...agentEnv(d.dir, as), ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, String(v)])), PATH: `${bin}:${process.env.PATH}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code_] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code: code_ };
}

test("every example in the member guide runs", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  mkdirSync(join(d.root, "bin"));
  writeFileSync(join(d.root, "bin", "dazzle"), `#!/bin/sh\nexec bun ${CLI} "$@"\n`);
  chmodSync(join(d.root, "bin", "dazzle"), 0o755);
  mkdirSync(join(d.root, "personas"));
  writeFileSync(join(d.root, "personas", "reviewer.md"), "You review changes before they merge.\n");

  // The state the examples assume: an open thread, runs to look at, a run in progress for the reader.
  const thread = says(d, "quagga", "Migrate the settings page: staging first, mind the rate limit.");
  const run = (agent: string, status: string) => Number(d.db.run("INSERT INTO runs (agent, harness, started_at, status, summary) VALUES (?, 'command', ?, ?, 'earlier work')", [agent, new Date().toISOString(), status]).lastInsertRowid);
  const quaggaRun = run("quagga", "ok");
  const myRun = run("zebroid", "running");
  const vars = { thread_id: thread.id, run_id: quaggaRun };

  expect(blocks.length).toBe(13);
  const ran: string[] = [];
  for (const code of blocks) {
    const lead = code.includes("dazzle hire");
    const pending = sh(d, lead ? "quagga" : "zebroid", code, vars);
    // The "ask and wait" example blocks until the teammate answers. Answer it.
    if (code.includes("dazzle wait --thread")) {
      const asked = await until(() => d.db.query("SELECT id FROM messages WHERE body LIKE '@pike which branch has the auth fix?'").get() as { id: number } | null, "the question to be posted");
      says(d, "pike", "It's on pike/auth.", asked.id);
    }
    const r = await pending;
    if (r.code !== 0) throw new Error(`this example from the guide failed (exit ${r.code}):\n${code}\n${r.err}${r.out}`);
    ran.push(r.out);
    if (code.includes("dazzle wait --thread")) expect(r.out).toContain("pike · ");
    if (code.includes("dazzle wait --thread")) expect(r.out).toContain("It's on pike/auth.");
    if (lead) expect(r.out).toContain("Hired grevy.");
  }

  // What the examples should have left behind.
  expect(d.db.query("SELECT body FROM messages WHERE author = 'zebroid' AND channel = 'general' ORDER BY id LIMIT 1").get()).toEqual({ body: "@pike the auth fix is on branch zebroid/auth. Tests pass locally." });
  expect(board.getMsg(d.db, thread.id).state).toBe("resolved"); // claimed, resolved, archived, unarchived
  expect(d.db.query("SELECT summary, slept_at IS NOT NULL AS slept FROM runs WHERE id = ?").get(myRun)).toEqual({ summary: "Migrated 3 of 5 pages. Next: billing and profile.", slept: 1 });
  expect(d.db.query("SELECT status FROM agents WHERE name = 'pike'").get()).toEqual({ status: "retired" });
  expect(d.db.query("SELECT fresh, fresh_reason FROM runs WHERE id = ?").get(myRun)).toEqual({ fresh: 1, fresh_reason: "Next is billing, which has nothing to do with the auth work." });
  expect(d.db.query("SELECT channel, author, for_human FROM messages WHERE body LIKE 'The beta is ready except%'").get()).toEqual({ channel: "human", author: "zebroid", for_human: "question" });
  expect(d.db.query("SELECT channel, author, mentions, for_human FROM messages WHERE body LIKE 'You can now search%'").get()).toEqual({ channel: "updates", author: "zebroid", mentions: "[]", for_human: "update" });
  expect(ran.join("\n")).toContain("staging first"); // the history lookups found the thread
  const tagged = d.db.query("SELECT id FROM messages WHERE body = 'The inbox header is missing on phones.'").get() as { id: number };
  expect(board.getMsg(d.db, tagged.id)).toMatchObject({ channel: "work", tags: ["bug", "web-app"] });
  expect(board.getMsg(d.db, thread.id).tags).toEqual([]); // tagged needs-me, then untagged
  expect(ran.join("\n")).toContain("tagged bug, web-app"); // read --open --tag bug listed it
}, 60_000);

test("what the guide says in prose holds", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const thread = says(d, "pike", "one");
  const reply = says(d, "zebroid", "two", thread.id);

  // "Pass --json to any command ... Messages include ..."
  const m = (await dz(d, ["read", "--thread", String(thread.id), "--json"], { as: "pike" })).json()[1];
  expect(Object.keys(m)).toEqual(expect.arrayContaining(["id", "thread_id", "channel", "author", "body", "reply_to", "state", "claimed_by", "tags", "created_at"]));
  // "whoami --json ... reports your name, whether you're the lead, your current run, your workspace and your notes folder"
  expect((await dz(d, ["whoami", "--json"], { as: "pike", run: 7 })).json()).toMatchObject({ name: "pike", lead: false, run: 7, workspace: d.root, notes: paths(d.dir).notes("pike") });
  expect((await dz(d, ["whoami", "--json"], { as: "quagga" })).json().lead).toBe(true);
  // "Commands that act on a thread accept any message in it."
  expect((await dz(d, ["claim", String(reply.id), "--json"], { as: "zebroid" })).json()).toMatchObject({ id: thread.id, state: "claimed", claimed_by: "zebroid" });
  // "claim fails if someone else already holds the thread, and the error names them."
  expect((await dz(d, ["claim", String(thread.id)], { as: "pike" })).err).toContain("already claimed by zebroid");
  // "Every command ends with a footer"; with --json it goes to standard error.
  says(d, "zebroid", "@pike ping");
  expect((await dz(d, ["whoami"], { as: "pike" })).out).toEndWith("· 1 new mention (general)\n");
  const j = await dz(d, ["whoami", "--json"], { as: "pike" });
  expect(j.err).toBe("· 1 new mention (general)\n");
  expect(() => j.json()).not.toThrow();
  // "What the human wrote to you ... is shown by its first line ... until you read it."
  const hold = await dz(d, ["post", "-c", "general", "--id", "@pike hold off on this.\nDetails below."]);
  expect((await dz(d, ["whoami"], { as: "pike" })).out).toContain(`· kei in #${hold.out.trim()}: @pike hold off on this.\n`);
  await dz(d, ["read", "--unread"], { as: "pike" });
  expect((await dz(d, ["whoami"], { as: "pike" })).out).not.toContain("· kei in #");
  // "post --id and reply --id print only the new message's ID", even with something waiting.
  const id = await dz(d, ["post", "--id", "a new thread"], { as: "pike" });
  expect(id.out).toMatch(/^\d+\n$/);
  expect(board.getMsg(d.db, Number(id.out)).body).toBe("a new thread");
  expect((await dz(d, ["reply", id.out.trim(), "--id", "and a reply"], { as: "zebroid" })).out).toMatch(/^\d+\n$/);
  expect(guide).not.toContain("jq");
  // "hire fails at the dazzle's agent limit" and only the lead hires.
  writeFileSync(join(d.root, "p.md"), "persona");
  expect((await dz(d, ["hire", "--persona", "p.md"], { as: "pike" })).err).toContain("only the lead can hire");
  // "dazzle guide" prints this guide, and "dazzle COMMAND --help" explains a command.
  expect((await dz(d, ["guide"])).out).toBe(guide.trimEnd() + "\n");
  expect((await dz(d, ["sleep", "--help"])).out).toContain("usage: dazzle sleep [--in DURATION | --until TIME] [--fresh] 'SUMMARY'");
  expect((await dz(d, ["sql", "SELECT sql FROM sqlite_master"], { as: "pike" })).out).toContain("CREATE TABLE agents");

  // "--search finds messages by their words, best match first, and shows the passage that matched,
  // with each match in [brackets]. Every word must appear, in any form ... With --json, each message also has .snippet"
  const few = says(d, "pike", "the rate limit is low");
  const many = says(d, "zebroid", "rate limits, rate limits everywhere", few.id);
  const s = await dz(d, ["read", "--search", "limit", "--from", "zebroid"], { as: "pike" });
  expect(s.out).toStartWith(`#${many.id} general · zebroid · `);
  expect(s.out).toContain("\n  rate [limits], rate [limits] everywhere\n");
  const hits = (await dz(d, ["read", "--search", '"rate limit" OR throttl*', "--json"], { as: "pike" })).json();
  expect(hits.map((m: any) => [m.id, m.snippet])).toEqual([[many.id, "[rate limits], [rate limits] everywhere"], [few.id, "the [rate limit] is low"]]);
  expect((await dz(d, ["read", "--search", "limit", "--resolved"], { as: "pike" })).out).toStartWith("No matches.\n");
  expect((await dz(d, ["read", "--search", "#"], { as: "pike" })).err).toContain('no word to search for in "#"');
}, 60_000);
