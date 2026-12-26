import { afterAll, expect, setDefaultTimeout, test as serial } from "bun:test";
import { retire } from "../src/agents";
import * as board from "../src/board";
import { openDb, SCHEMA_VERSION } from "../src/db";
import { appliedFormula } from "../src/formula";
import { paths } from "../src/dir";
import { cleanup, dz, mk, open, sleep } from "./helpers";

// These tests start real processes, which is slow on a busy machine. Bun's five seconds failed them for being slow, not wrong.
setDefaultTimeout(120_000);

afterAll(cleanup);
// Every test has its own dazzle, so they run at once.
const test = serial.concurrent;

const human = { name: "kei", human: true };
const as = (name: string) => ({ name, human: false });

test("mentions resolve against the team and ignore lookalikes", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const t = board.team(d.db);
  const m = (s: string) => board.resolveMentions(s, t);
  expect(m("@pike which branch?").names).toEqual(["pike"]);
  expect(m("thanks @Pike, and @zebroid.").names).toEqual(["pike", "zebroid"]);
  expect(m("@lead please look").names).toEqual(["quagga"]);
  expect(m("@all standup").names.sort()).toEqual(["pike", "quagga", "zebroid"]);
  expect(m("@human and @kei are the same person").names).toEqual(["human"]);
  expect(m("(@pike)").names).toEqual(["pike"]);
  expect(m("mail pike@example.com or see user@pike").names).toEqual([]); // not at a word start
  expect(m("run `@pike` or npm i @types/node").names).toEqual([]);
  expect(m("pike, no at-sign").names).toEqual([]);
  expect(m("@pikeperch and @nobody")).toEqual({ names: [], unknown: ["pikeperch", "nobody"] });
});

test("posts wake the right people", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const wakes = (msg: number) => (d.db.query("SELECT agent, reason FROM wakes WHERE source_msg = ? ORDER BY agent").all(msg) as any[]).map((w) => `${w.agent}:${w.reason}`);

  const ask = board.post(d.db, as("pike"), { body: "@zebroid and @pike: who has the auth fix?" });
  expect(wakes(ask.id)).toEqual(["zebroid:mention"]); // mentioning yourself wakes no one

  const answer = board.post(d.db, as("zebroid"), { replyTo: ask.id, body: "I do" });
  expect(wakes(answer.id)).toEqual(["pike:reply"]); // a reply wakes the parent's author
  expect(answer.thread_id).toBe(ask.id);
  expect(answer.channel).toBe("general");

  const fromHuman = board.post(d.db, human, { channel: "ideas", body: "what about dark mode?" });
  expect(wakes(fromHuman.id)).toEqual(["quagga:human"]); // any human post wakes the lead

  const toHuman = board.post(d.db, as("pike"), { channel: "human", body: "need a decision", kind: "question" });
  expect(wakes(toHuman.id)).toEqual(["human:mention"]);
  const reply = board.post(d.db, human, { replyTo: toHuman.id, body: "ship it" });
  expect(wakes(reply.id)).toEqual(["pike:reply", "quagga:human"]);

  retire(d.db, d.dir, "quagga", "zebroid", "done");
  expect(wakes(board.post(d.db, as("pike"), { body: "@zebroid still there?" }).id)).toEqual([]); // retired agents don't wake
});

test("thread state: claim, release, resolve, reopen, archive", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const root = board.post(d.db, as("pike"), { channel: "work", body: "Migrate the settings page" });
  const reply = board.post(d.db, as("zebroid"), { replyTo: root.id, body: "which library?" });
  const state = () => board.getMsg(d.db, root.id);

  // Any message in a thread stands for the whole thread.
  expect(board.claim(d.db, as("zebroid"), reply.id)).toMatchObject({ id: root.id, state: "claimed", claimed_by: "zebroid" });
  expect(() => board.claim(d.db, as("pike"), root.id)).toThrow("already claimed by zebroid");
  expect(() => board.claim(d.db, as("zebroid"), root.id)).toThrow("you already hold");
  expect(() => board.release(d.db, as("pike"), root.id)).toThrow("Only they or the human");

  board.archive(d.db, as("pike"), root.id);
  expect(state().state).toBe("archived");
  board.archive(d.db, as("pike"), root.id, true);
  expect(state()).toMatchObject({ state: "claimed", claimed_by: "zebroid" }); // undo restores what it was

  board.release(d.db, as("zebroid"), root.id);
  expect(state()).toMatchObject({ state: "open", claimed_by: null });

  expect(() => board.resolve(d.db, as("pike"), root.id, "  ")).toThrow("closing note");
  board.resolve(d.db, as("pike"), root.id, "Done in a1b2c3d");
  expect(state().state).toBe("resolved");
  expect(board.read(d.db, as("pike"), { thread: root.id }).msgs.at(-1)).toMatchObject({ body: "Done in a1b2c3d", reply_to: root.id });
  expect(() => board.claim(d.db, as("pike"), root.id)).toThrow("Reopen it first");
  board.reopen(d.db, as("zebroid"), root.id, "the profile page still uses the old one");
  expect(state().state).toBe("open");

  // A closing note that reaches the human lands with the change, as an update.
  const ask = board.post(d.db, as("pike"), { kind: "question", body: "Ship on Friday?" });
  expect(board.resolve(d.db, as("pike"), ask.id, "Shipped.").state).toBe("resolved");
  expect(board.read(d.db, as("pike"), { thread: ask.id }).msgs.at(-1)).toMatchObject({ body: "Shipped.", for_human: "update" });

  // Every change is in the log with who made it.
  const logged = (d.db.query("SELECT body FROM messages WHERE channel = 'log' AND body LIKE '%#' || ? || ' %'").all(root.id) as any[]).map((r) => r.body.split(" #")[0]);
  expect(logged).toEqual(["zebroid claimed", "pike archived", "pike unarchived", "zebroid released", "pike resolved", "zebroid reopened"]);
});

test("retiring an agent releases its claims, even on archived threads", async () => {
  const d = await mk({ agents: ["pike"] });
  const a = board.post(d.db, human, { body: "one" }), b = board.post(d.db, human, { body: "two" });
  board.claim(d.db, as("pike"), a.id);
  board.claim(d.db, as("pike"), b.id);
  board.archive(d.db, human, b.id);
  retire(d.db, d.dir, "quagga", "pike", "reviews moved to CI");
  expect(board.getMsg(d.db, a.id)).toMatchObject({ state: "open", claimed_by: null });
  board.archive(d.db, human, b.id, true);
  expect(board.getMsg(d.db, b.id)).toMatchObject({ state: "open", claimed_by: null });
});

test("a claim is atomic: of many concurrent claims exactly one wins", async () => {
  const names = ["pike", "zebroid", "zonkey", "zorse", "hebra"];
  const d = await mk({ agents: names });
  const roots = [1, 2, 3].map((n) => board.post(d.db, human, { channel: "work", body: `task ${n}` }).id);
  // Real processes racing on the same file, several times over.
  const results = await Promise.all(roots.flatMap((id) => names.map((name) => dz(d, ["claim", String(id)], { as: name }))));
  for (const [i, id] of roots.entries()) {
    const mine = results.slice(i * names.length, (i + 1) * names.length);
    const won = mine.filter((r) => r.code === 0);
    expect(won.length).toBe(1);
    const holder = board.getMsg(d.db, id).claimed_by!;
    for (const r of mine.filter((r) => r.code !== 0)) expect(r.err).toContain(`already claimed by ${holder}`);
    expect(d.db.query("SELECT count(*) AS n FROM messages WHERE channel = 'log' AND body LIKE ?").get(`% claimed #${id} %`)).toEqual({ n: 1 });
  }
});

test("reading: unread cursors, archived threads", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const pike = as("pike");
  const unread = () => {
    const r = board.read(d.db, pike, { unread: true });
    board.markSeen(d.db, pike, r.msgs, true);
    return r.msgs.map((m) => m.body);
  };
  expect(unread()).toEqual([]); // a new hire starts with the existing board read

  const a = board.post(d.db, as("zebroid"), { body: "rate limit is 100/min" });
  board.post(d.db, as("zebroid"), { channel: "work", body: "staging is down" });
  board.post(d.db, pike, { body: "my own post" });
  expect(unread()).toEqual(["rate limit is 100/min", "staging is down"]); // every channel, not your own posts, not the log
  expect(unread()).toEqual([]);
  expect(board.read(d.db, as("zebroid"), { unread: true }).msgs.map((m) => m.body)).toEqual(["my own post"]); // read state is per agent

  board.archive(d.db, pike, a.id);
  const bodies = (f: board.Filter) => board.read(d.db, pike, f).msgs.map((m) => m.body);
  expect(bodies({})).toEqual(["staging is down", "my own post"]);
  expect(bodies({ channel: "general", all: true })).toEqual(["rate limit is 100/min", "my own post"]);
  expect(bodies({ thread: a.id })).toEqual(["rate limit is 100/min"]); // asking by ID always works
  expect(bodies({ from: "zebroid", channel: "work" })).toEqual(["staging is down"]);
  expect(bodies({ state: "open" })).toEqual(["staging is down", "my own post"]);

  // The limit keeps the newest, and unread keeps the oldest so nothing is skipped.
  for (let i = 0; i < 5; i++) board.post(d.db, as("zebroid"), { channel: "bulk", body: `n${i}` });
  expect(board.read(d.db, pike, { channel: "bulk", limit: 2 })).toMatchObject({ msgs: [{ body: "n3" }, { body: "n4" }], more: 3 });
  expect(board.read(d.db, pike, { unread: true, limit: 2 })).toMatchObject({ msgs: [{ body: "n0" }, { body: "n1" }], more: 3 });

  // Behind in a channel on either side of `log` in the alphabet, with its own and archived messages first: nothing is missed.
  unread();
  board.post(d.db, pike, { channel: "a", body: "own" });
  const hidden = board.post(d.db, as("zebroid"), { channel: "z", body: "hidden" });
  board.archive(d.db, pike, hidden.id);
  board.post(d.db, as("zebroid"), { channel: "z", body: "last" });
  board.post(d.db, as("zebroid"), { channel: "a", body: "first" });
  expect(bodies({ unread: true, all: true })).toEqual(["hidden", "last", "first"]);
  expect(unread()).toEqual(["last", "first"]);
});

test("search: ranked full-text matches with a snippet, narrowed like read", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const pike = as("pike"), zebroid = as("zebroid");
  const limit = board.post(d.db, zebroid, { body: "The rate limit is 100/min." });
  const reply = board.post(d.db, pike, { replyTo: limit.id, body: "Rate-limiting the API again: rate limits everywhere, rate after rate." });
  const work = board.post(d.db, pike, { channel: "work", body: "Staging is down.\nThe café\tpage too." });
  const old = board.post(d.db, zebroid, { channel: "work", body: "an old staging plan" });
  const ids = (q: string, f: board.Filter = {}) => board.search(d.db, pike, q, f).msgs.map((m) => m.id);

  expect(ids("rate")).toEqual([reply.id, limit.id]); // the message that says it most comes first
  expect(ids("rate limits")).toEqual([reply.id, limit.id]); // every word, stemmed
  expect(ids('"limit is"')).toEqual([limit.id]); // a phrase
  expect(ids("stag*")).toEqual([old.id, work.id]); // a prefix; equal ranks put the newest first
  expect(ids("cafe OR 100")).toEqual(expect.arrayContaining([work.id, limit.id])); // either side, accents ignored
  expect(ids("cafe 100")).toEqual([]);
  // Stray syntax is plain text, never an SQL error.
  for (const q of ['"staging', 'staging "down', "staging:", "(staging", "-staging", "staging OR", "OR staging", "staging)", "staging*  *", "staging AND down"]) expect([q, ids(q).includes(work.id)]).toEqual([q, true]);
  expect(() => ids("# % *")).toThrow("no word to search for");

  // The snippet is the passage on one line, with the matches marked.
  const [hit] = board.search(d.db, pike, "cafe", {}, ["<b>", "</b>"]).msgs;
  expect(hit).toMatchObject({ id: work.id, body: "Staging is down.\nThe café\tpage too.", snippet: "Staging is down. The <b>café</b> page too." });

  // The filters read has. A state keeps the matches in threads in that state, replies included.
  expect(ids("rate", { from: "zebroid" })).toEqual([limit.id]);
  expect(ids("staging", { channel: "work", limit: 1 })).toEqual([old.id]);
  expect(board.search(d.db, pike, "staging", { limit: 1 }).more).toBe(1);
  expect(ids("rate", { thread: reply.id })).toEqual([reply.id, limit.id]);
  board.claim(d.db, pike, limit.id);
  expect(ids("rate", { state: "mine" })).toEqual([reply.id, limit.id]);
  expect(ids("rate", { state: "open" })).toEqual([]);
  board.resolve(d.db, pike, work.id, "back up");
  expect(ids("staging", { state: "resolved" })).toEqual([work.id]);
  d.db.run("UPDATE messages SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", [old.id]);
  expect(ids("staging", { channel: "work", since: "2025-01-01T00:00:00.000Z" })).toEqual([work.id]);
  // Archived threads stay hidden unless all, and the log is searched too.
  board.archive(d.db, pike, old.id);
  expect(ids("staging", { channel: "work" })).toEqual([work.id]);
  expect(ids("staging", { channel: "work", all: true })).toEqual(expect.arrayContaining([work.id, old.id]));
  expect(board.search(d.db, pike, "archived").msgs.map((m) => m.channel)).toEqual(["log"]);
});

test("search: SQLite starts from the matches, whatever narrows them", async () => {
  const d = await mk({ agents: ["pike"] });
  const { id } = board.post(d.db, as("pike"), { body: "staging" });
  const ran: string[] = [], query = d.db.query.bind(d.db);
  d.db.query = ((sql: string) => (ran.push(sql), query(sql))) as typeof d.db.query;
  // --unread with a channel once looked up every unread message of the channel in the index: seconds on a long board.
  for (const f of [{}, { unread: true, channel: "log" }, { unread: true, channel: "log", state: "any" }, { thread: id }, { state: "open", tag: "bug" }] as board.Filter[]) {
    ran.length = 0;
    board.search(d.db, as("pike"), "staging", f);
    const plans = ran.filter((sql) => sql.includes("MATCH")).map((sql) => (query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])[0]!.detail);
    expect([f, plans]).toEqual([f, Array(2).fill(expect.stringMatching(/^SCAN messages_fts /))]);
  }
});

test("search: the index is derived, built for existing boards and kept in step", async () => {
  const d = await mk({ agents: ["pike"] });
  const pike = as("pike");
  const first = board.post(d.db, pike, { body: "written before the index existed" });
  // A board from before the index: no index, no trigger. Opening it indexes what is there.
  d.db.exec("DROP TRIGGER messages_fts_insert; DROP TABLE messages_fts");
  const before = board.post(d.db, pike, { body: "also written before it" });
  const messages = () => d.db.query("SELECT * FROM messages ORDER BY id").all();
  const kept = messages();
  let db = openDb(paths(d.dir).db);
  const ids = (q: string) => board.search(db, pike, q).msgs.map((m) => m.id);
  expect(ids("written before")).toEqual([before.id, first.id]);
  expect(messages()).toEqual(kept); // building the index changed no message
  // A board used where SQLite has no FTS5 loses its trigger, so posts there go unindexed.
  // Back on a SQLite with FTS5 the trigger returns and the index catches up.
  db.exec("DROP TRIGGER messages_fts_insert");
  const meanwhile = board.post(db, pike, { body: "posted without the trigger" });
  db = openDb(paths(d.dir).db);
  expect(ids("trigger")).toEqual([meanwhile.id]);
  expect(ids("written before")).toEqual([before.id, first.id]); // nothing indexed twice
  const back = board.post(db, pike, { body: "posted with the trigger back" });
  expect(ids("trigger").sort()).toEqual([meanwhile.id, back.id]);
  expect(() => db.run("INSERT INTO messages_fts (messages_fts, rank) VALUES ('integrity-check', 1)")).not.toThrow(); // the index matches the messages
});

test("the footer counts what is waiting, and reading clears it", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const ask = board.post(d.db, as("zebroid"), { body: "@pike ping" });
  board.post(d.db, as("zebroid"), { channel: "work", body: "@pike and again" });
  expect((await dz(d, ["read", "-c", "log", "--limit", "1"], { as: "pike" })).out).toEndWith("· 2 new mentions (general, work)\n");
  // A filtered read clears only what it showed.
  expect((await dz(d, ["read", "--thread", String(ask.id)], { as: "pike" })).out).toEndWith("· 1 new mention (work)\n");
  const r = await dz(d, ["read", "--unread", "--json"], { as: "pike" });
  expect(r.json().map((m: any) => m.body)).toEqual(["@pike ping", "@pike and again"]);
  expect(r.err).toBe(""); // nothing waiting now, and JSON output stays clean
  expect((await dz(d, ["read", "--unread"], { as: "pike" })).out).toBe("Nothing unread.\n· no new mentions\n");
});

test("the footer shows what the human wrote to you by its first line, until you read it", async () => {
  const d = await mk({ agents: ["pike", "zebroid"] });
  const kei = { name: appliedFormula(d.db).human, human: true };
  const task = board.post(d.db, as("zebroid"), { channel: "work", body: "Build the chat command" });
  board.claim(d.db, as("pike"), task.id);
  // The human replies in the thread pike holds, without mentioning it: that alone wakes no one but the lead.
  board.post(d.db, kei, { replyTo: task.id, body: "Shelved for now: do not build this.\nMore later." });
  const quick = board.post(d.db, kei, { channel: "general", body: "@pike a quick one?" });
  board.post(d.db, as("zebroid"), { body: "@pike ping" }); // a teammate's mention stays a count
  const out = (await dz(d, ["whoami"], { as: "pike" })).out;
  expect(out).toEndWith(`· kei in #${task.id}: Shelved for now: do not build this.\n· kei in #${quick.id}: @pike a quick one?\n· 1 new mention (general)\n`);
  // With --json it goes to standard error, as the rest of the footer does.
  expect((await dz(d, ["whoami", "--json"], { as: "pike" })).err).toContain("· kei in #");
  // Reading the thread and the mentions clears them.
  await dz(d, ["read", "--thread", String(task.id)], { as: "pike" });
  expect((await dz(d, ["read", "--unread"], { as: "pike" })).out).toEndWith("· no new mentions\n");
  // Zebroid started the thread, so the human's reply there is a reply to it; the mention of pike isn't its.
  expect((await dz(d, ["whoami"], { as: "zebroid" })).out).toEndWith(`· kei in #${task.id}: Shelved for now: do not build this.\n`);
});

test("the CLI: post from stdin, json fields, saying which kind reaches the human, read-only sql", async () => {
  const d = await mk({ agents: ["pike"] });
  const p = await dz(d, ["post", "-c", "general", "--json", "-"], { as: "pike", stdin: "line one\n$HOME `x` stays literal\n" });
  expect(p.json()).toMatchObject({ channel: "general", author: "pike", body: "line one\n$HOME `x` stays literal", reply_to: null, state: "open", claimed_by: null });

  // A call without a token is the human. A wrong token is an error, not the human.
  expect((await dz(d, ["post", "hello team", "--json"])).json().author).toBe("kei");
  expect((await dz(d, ["post", "x"], { env: { DAZZLE_AGENT: "pike", DAZZLE_TOKEN: "wrong" } })).err).toContain("DAZZLE_TOKEN doesn't match");

  // What reaches the human must say which kind it is.
  const bare = await dz(d, ["human", "Need a decision: ship Friday?"], { as: "pike" });
  expect(bare.code).toBe(1);
  expect(bare.err).toContain("--question");
  expect((await dz(d, ["post", "-c", "work", "fyi @human the build is green"], { as: "pike" })).err).toContain("say which kind it is");
  expect((await dz(d, ["human", "--question", "--update", "x"], { as: "pike" })).err).toContain("not both");
  expect((await dz(d, ["post", "-c", "work", "--update", "--json", "fyi @human the build is green"], { as: "pike" })).json().for_human).toBe("update");

  const q = await dz(d, ["sql", "SELECT count(*) AS n FROM agents WHERE status = 'active'", "--json"], { as: "pike" });
  expect(q.json()).toEqual([{ n: 2 }]);
  const messages = () => d.db.query("SELECT count(*) AS n FROM messages").get();
  const before = messages();
  const write = await dz(d, ["sql", "DELETE FROM messages"], { as: "pike" });
  expect([write.code, write.err]).toEqual([1, expect.stringContaining("can only read")]);
  expect(messages()).toEqual(before);

  // Paused: agents can't write, but can always reach the human.
  await dz(d, ["pause"]);
  expect((await dz(d, ["post", "x"], { as: "pike" })).err).toContain("paused");
  expect((await dz(d, ["human", "--update", "still here"], { as: "pike" })).code).toBe(0);
  expect((await dz(d, ["pause"], { as: "pike" })).err).toContain("only the human");
  expect((await dz(d, ["bogus"])).err).toContain('unknown command "bogus"');
  expect((await dz(d, ["read", "--bogus"])).err).toContain("unknown option --bogus");
});

test("the inbox: questions first, then updates, by the kind each sender gave, each with its own limit", async () => {
  const d = await mk({ agents: ["pike"] });
  const pike = as("pike");

  // A kind with no channel picks one; the kind, not the channel, decides the group.
  for (let i = 0; i < 3; i++) expect(board.post(d.db, pike, { kind: "update", body: `done ${i}` }).channel).toBe("updates");
  const ask = board.post(d.db, pike, { kind: "question", body: "Ship Friday?" });
  expect([ask.channel, ask.for_human]).toEqual(["human", "question"]);
  board.post(d.db, pike, { channel: "work", kind: "question", body: "fyi @human the build is green" });
  const misfiled = board.post(d.db, pike, { channel: "human", kind: "update", body: "the guide changed" });
  board.post(d.db, human, { channel: "updates", body: "the human's own post" });
  expect(board.post(d.db, human, { channel: "human", kind: "update", body: "a note to self" }).for_human).toBeNull(); // the human's posts carry no kind
  expect(() => board.post(d.db, pike, { replyTo: ask.id, body: "any news?" })).toThrow("say which kind it is");
  const box = board.inbox(d.db, false, 2);
  expect(box.map((m) => [m.body, m.update])).toEqual([["Ship Friday?", false], ["fyi @human the build is green", false], ["done 2", true], ["the guide changed", true]]);

  // The human moves a misfiled message; only its kind changes, and the log says so.
  const before = d.db.query("SELECT body, channel, author, created_at FROM messages WHERE id = ?").get(misfiled.id);
  board.setKind(d.db, human, misfiled.id, "question");
  expect(board.inbox(d.db, false).filter((m) => !m.update).map((m) => m.body)).toContain("the guide changed");
  expect(d.db.query("SELECT body, channel, author, created_at FROM messages WHERE id = ?").get(misfiled.id)).toEqual(before);
  expect(d.db.query("SELECT body FROM messages WHERE channel = 'log' ORDER BY id DESC LIMIT 1").get()).toEqual({ body: `kei moved #${misfiled.id} to questions` });

  // The command shows questions, then updates, and marks what it showed as seen.
  const out = (await dz(d, ["inbox"])).out;
  expect(out.indexOf("Questions\n")).toBe(0);
  expect(out.indexOf("Ship Friday?")).toBeLessThan(out.indexOf("\nUpdates\n"));
  expect(out.indexOf("\nUpdates\n")).toBeLessThan(out.indexOf("done 0"));
  expect(out).toContain("· new");
  expect((await dz(d, ["inbox"])).out).not.toContain("· new");
  board.archive(d.db, human, ask.id);
  expect((await dz(d, ["inbox"])).out).not.toContain("Ship Friday?");
});

test("tags label a thread: set when posting, added and removed later, logged, and narrow read and search", async () => {
  const d = await mk({ agents: ["pike"] });
  const posted = await dz(d, ["post", "--tag", "bug, Web App", "--json", "The inbox header is missing."], { as: "pike" });
  const id = posted.json().id;
  expect(posted.json().tags).toEqual(["bug", "web-app"]);
  expect((await dz(d, ["post", "--tag", "bug", "Unrelated: the log is slow."], { as: "pike" })).out).toContain("Tagged: bug.");
  const reply = board.post(d.db, as("pike"), { replyTo: id, body: "Found it." });
  expect(reply.tags).toEqual(["bug", "web-app"]); // every message of the thread carries the thread's tags

  // Tag through any message of the thread; adding a tag it has is no change.
  expect((await dz(d, ["tag", String(reply.id), "needs-me", "bug"])).out).toBe(`#${id} is tagged bug, needs-me, web-app.\n`);
  expect((await dz(d, ["tag", String(id), "bug", "--remove"], { as: "pike" })).out).toContain(`#${id} is tagged needs-me, web-app.`);
  const logged = (d.db.query("SELECT body FROM messages WHERE channel = 'log' AND body LIKE '%tagged #%' ORDER BY id").all() as { body: string }[]).map((r) => r.body);
  expect(logged).toEqual([`kei tagged #${id} "The inbox header is missing.": needs-me`, `pike untagged #${id} "The inbox header is missing.": bug`]);

  // Only threads with the tag: as a thread list, as messages, and in a search.
  const open = await dz(d, ["read", "--open", "--tag", "web-app"]);
  expect(open.out).toContain(`#${id} general · pike`);
  expect(open.out).toContain("tagged needs-me, web-app");
  expect(open.out).not.toContain("the log is slow");
  expect((await dz(d, ["read", "--tag", "web-app", "--json"])).json().map((m: board.Msg) => m.id)).toEqual([id, reply.id]);
  expect((await dz(d, ["read", "--search", "the", "--tag", "bug", "--json"])).json().map((m: board.Msg) => m.body)).toEqual(["Unrelated: the log is slow."]);

  // Tags are words; a log entry isn't a thread; the messages themselves never change.
  expect((await dz(d, ["tag", String(id), "no/slashes"])).err).toContain(`"no/slashes" can't be a tag`);
  expect((await dz(d, ["tag", String(id)])).err).toContain("name at least one tag");
  const entry = (d.db.query("SELECT id FROM messages WHERE channel = 'log' ORDER BY id LIMIT 1").get() as { id: number }).id;
  expect((await dz(d, ["tag", String(entry), "x"])).err).toContain("is a log entry, not a thread");
  expect(board.getMsg(d.db, id).body).toBe("The inbox header is missing.");
});

test("a board from before tags opens with every message as it was, and old messages for the human get a kind", async () => {
  const d = await mk({ agents: ["pike"] });
  const m = board.post(d.db, as("pike"), { body: "Written before tags existed." });
  const ask = board.post(d.db, as("pike"), { channel: "work", kind: "question", body: "@human ship it?" });
  const done = board.post(d.db, as("pike"), { kind: "update", body: "Shipped." });
  board.post(d.db, human, { channel: "human", body: "A note to self." });
  d.db.exec("DROP INDEX messages_state; DROP INDEX messages_for_human; DROP INDEX runs_running; DROP INDEX runs_started; DROP TABLE tags; ALTER TABLE messages DROP COLUMN for_human; ALTER TABLE runs DROP COLUMN context; ALTER TABLE runs DROP COLUMN fresh_reason; PRAGMA user_version = 1"); // the board as that version left it
  const before = d.db.query("SELECT * FROM messages ORDER BY id").all();
  d.db.close();
  // Commands that start at once all upgrade the board: one does, and the rest find it done.
  const opened = await Promise.all(Array.from({ length: 6 }, () => dz(d, ["read"])));
  expect(opened.map((r) => [r.code, r.err.trim()])).toEqual(Array.from({ length: 6 }, () => [0, ""]));
  d.db = openDb(paths(d.dir).db);
  expect(d.db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  // What was written stays as it was. A message for the human is filed by where it was sent.
  const kinds: Record<number, string> = { [ask.id]: "question", [done.id]: "update" };
  expect(d.db.query("SELECT * FROM messages ORDER BY id").all()).toEqual(before.map((r: any) => ({ ...r, for_human: kinds[r.id] ?? null })));
  expect(board.tag(d.db, as("pike"), m.id, ["old"]).tags).toEqual(["old"]);
});

test("a post waits for another process that holds the write lock for a while, rather than failing", async () => {
  const d = await mk({ agents: ["pike"] });
  // Another process takes the board's write lock and keeps it until the test lets go.
  const holder = Bun.spawn(["bun", "-e", `const { Database } = require("bun:sqlite"); const db = new Database(process.argv[1]); db.exec("BEGIN IMMEDIATE"); console.log("held"); while (!require("fs").existsSync(process.argv[2])) Bun.sleepSync(20); db.exec("COMMIT");`, paths(d.dir).db, `${d.dir}/go`], { stdout: "pipe" });
  const reader = holder.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
  let finished = false;
  const posts = Promise.all([dz(d, ["post", "Posted while the board was busy."]), dz(d, ["post", "Me too."], { as: "pike" })]).finally(() => (finished = true));
  await sleep(1500);
  const waiting = !finished;
  open(d);
  const [human, agent] = await posts;
  await holder.exited;
  expect(waiting).toBe(true); // a second and a half in, neither had failed with "database is locked"
  expect([human.code, human.err, agent.code, agent.err]).toEqual([0, "", 0, ""]);
  expect(d.db.query("SELECT count(*) AS n FROM messages WHERE body IN ('Posted while the board was busy.', 'Me too.')").get()).toEqual({ n: 2 });
});
