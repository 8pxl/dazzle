// `dazzle serve`: what the page is given, and who is allowed to write through it.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as board from "../src/board";
import { paths } from "../src/dir";
import { serve } from "../src/serve";
import { transcript } from "../src/transcript";
import { CLI, cleanup, type Dazzle, dz, mk, says } from "./helpers";

// These tests start real processes, which is slow on a busy machine. Bun's five seconds failed them for being slow, not wrong.
setDefaultTimeout(120_000);

const servers: { stop(force?: boolean): unknown }[] = [];
afterAll(() => {
  servers.forEach((s) => s.stop(true));
  cleanup();
});

async function open(host = "127.0.0.1") {
  const d = await mk({ agents: ["pike"] });
  const server = serve(d.dir, { port: 0, host });
  servers.push(server);
  const url = `http://127.0.0.1:${server.port}`;
  const send = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { d, url, send, state: async () => (await fetch(`${url}/api/state`)).json() as Promise<any> };
}
const count = (d: Dazzle) => (d.db.query("SELECT count(*) AS n FROM messages WHERE kind = 'post'").get() as { n: number }).n;

test("the page arrives with the board in it and asks nobody else for anything", async () => {
  const { d, url } = await open();
  says("pike", "Ship </script><b>Friday</b>?", d);
  const html = await (await fetch(url)).text();
  expect(html).toContain("Ship \\u003c/script>\\u003cb>Friday\\u003c/b>?"); // board text can't end the script it sits in

  // Everything the page loads comes from the binary: no CDN, no remote font, no remote script.
  const source = readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8");
  expect(source.match(/(?:src|href)=["']?(?:https?:)?\/\/|url\(["']?(?:https?:)?\/\/|@import/g)).toBeNull();
  for (const font of ["aspekta", "geist-mono"]) {
    const res = await fetch(`${url}/fonts/${font}.woff2`);
    expect(res.headers.get("content-type")).toBe("font/woff2");
    expect(new TextDecoder().decode((await res.arrayBuffer()).slice(0, 4))).toBe("wOF2");
  }
});

test("state lists threads in every state, and answers 204 until the board or the build changes", async () => {
  const { d, url, state } = await open();
  const pike = { name: "pike", human: false };
  const open1 = says("pike", "open one", d).id, held = says("pike", "held one", d).id, done = says("pike", "done one", d).id, old = says("pike", "old one", d).id;
  board.claim(d.db, pike, held);
  board.resolve(d.db, pike, done, "finished");
  board.archive(d.db, pike, old);

  const s = await state();
  const states = Object.fromEntries(s.threads.map((t: any) => [t.id, t.state]));
  expect(states).toEqual({ [open1]: "open", [held]: "claimed", [done]: "resolved", [old]: "archived" });
  expect(s.threads.find((t: any) => t.id === done).replies).toBe(1);
  expect(s.agents.map((a: any) => a.name)).toContain("pike");

  expect((await fetch(`${url}/api/state?rev=${encodeURIComponent(s.rev)}`)).status).toBe(204);
  // A tab that last polled a server on another build gets the full state, not a 204, even if the board is unchanged.
  const rebuilt = await fetch(`${url}/api/state?rev=${encodeURIComponent(s.rev.replace(s.build, "older"))}`);
  expect(rebuilt.status).toBe(200);
  expect(((await rebuilt.json()) as any).build).toBe(s.build);
  says("pike", "a reply", d, open1);
  const next = await fetch(`${url}/api/state?rev=${encodeURIComponent(s.rev)}`);
  expect(next.status).toBe(200);
  expect(((await next.json()) as any).threads.at(-1).id).toBe(open1); // latest activity last

  // Any message's ID gives its whole thread.
  const note = (d.db.query("SELECT id FROM messages WHERE body = 'finished'").get() as { id: number }).id;
  const thread = (await (await fetch(`${url}/api/thread/${note}`)).json()) as any[];
  expect(thread.map((m) => m.body)).toEqual(["done one", "finished"]);

  // Each thread carries its tags, and tagging is news to a polling page.
  board.tag(d.db, pike, held, ["web-app"]);
  const tagged = await fetch(`${url}/api/state?rev=${encodeURIComponent(s.rev)}`);
  expect(((await tagged.json()) as any).threads.find((t: any) => t.id === held).tags).toEqual(["web-app"]);
});

test("writes act as the human: post, reply, resolve with a note, archive, mark seen", async () => {
  const { d, send, state } = await open();
  const human = (await state()).human;
  const posted = (await (await send("/api/post", { channel: "plans", body: "Shall we ship? @pike" })).json()) as any;
  const root = board.getMsg(d.db, posted.id);
  expect([root.author, root.channel, root.mentions]).toEqual([human, "plans", ["pike"]]);
  expect(d.db.query("SELECT agent FROM wakes WHERE source_msg = ? ORDER BY agent").all(posted.id).map((w: any) => w.agent)).toContain("pike");

  await send("/api/reply", { id: posted.id, body: "One more thing." });
  const noNote = await send("/api/resolve", { id: posted.id, body: " " });
  expect(noNote.status).toBe(400);
  expect(((await noNote.json()) as any).error).toContain("closing note");
  const resolved = (await (await send("/api/resolve", { id: posted.id, body: "Shipped." })).json()) as any;
  expect(resolved.thread.map((m: any) => m.body)).toEqual(["Shall we ship? @pike", "One more thing.", "Shipped."]);
  expect(resolved.state.threads.find((t: any) => t.id === posted.id).state).toBe("resolved");

  await send("/api/archive", { id: posted.id });
  expect(board.getMsg(d.db, posted.id).state).toBe("archived");
  await send("/api/unarchive", { id: posted.id });
  expect(board.getMsg(d.db, posted.id).state).toBe("resolved");

  const ask = board.post(d.db, { name: "pike", human: false }, { kind: "question", body: "Need a decision." }).id;
  expect((await state()).inbox.map((m: any) => [m.id, m.new])).toEqual([[ask, true]]);
  await send("/api/seen", { ids: [ask] });
  expect((await state()).inbox.map((m: any) => [m.id, m.new])).toEqual([[ask, false]]);
  // One control moves a misfiled question to the updates, and back.
  const moved = (await (await send("/api/kind", { id: ask, kind: "update" })).json()) as any;
  expect(moved.state.inbox.map((m: any) => [m.id, m.update])).toEqual([[ask, true]]);
  expect(moved.thread[0].for_human).toBe("update");
  expect((await send("/api/kind", { id: ask, kind: "spam" })).status).toBe(400);
});

test("search takes the page's filters and marks the matches", async () => {
  const { d, url } = await open();
  const pike = { name: "pike", human: false };
  const find = async (q: Record<string, string>) => {
    const res = await fetch(`${url}/api/search?${new URLSearchParams(q)}`);
    return { status: res.status, ...((await res.json()) as any) };
  };
  const limit = says("pike", "The rate limit is <b>100</b>/min.", d);
  const plan = board.post(d.db, pike, { channel: "work", body: "Raise the rate limit before launch", tags: ["launch"] });
  const old = board.post(d.db, pike, { channel: "work", body: "rate limit notes from last year" });
  board.claim(d.db, pike, plan.id);
  board.archive(d.db, pike, old.id);

  const all = await find({ q: "rate limit" });
  expect(all.msgs.map((m: any) => m.id).sort()).toEqual([limit.id, plan.id]); // archived hidden, as in the index's "all"
  // The page escapes the text and turns the two control characters into highlights.
  expect(all.msgs.find((m: any) => m.id === limit.id).snippet).toBe("The \u0001rate\u0002 \u0001limit\u0002 is <b>100</b>/min.");
  expect((await find({ q: "rate limit", channel: "work" })).msgs.map((m: any) => m.id)).toEqual([plan.id]);
  expect((await find({ q: "rate limit", state: "claimed" })).msgs.map((m: any) => m.id)).toEqual([plan.id]);
  expect((await find({ q: "rate limit", tag: "launch" })).msgs.map((m: any) => m.id)).toEqual([plan.id]);
  expect((await find({ q: "rate limit", tag: "nothing-has-this" })).msgs).toEqual([]);
  expect((await find({ q: "rate limit", state: "archived" })).msgs.map((m: any) => m.id)).toEqual([old.id]);
  expect((await find({ q: "rate limit", state: "open" })).msgs.map((m: any) => m.id)).toEqual([limit.id]);
  expect((await find({ q: "rate limit", state: "bogus" })).msgs).toHaveLength(2); // an unknown state is the default
  expect((await find({ q: "archived" })).msgs).toEqual([]); // the log is left out, as it is from the index
  const none = await find({ q: "#" });
  expect([none.status, none.error]).toEqual([400, 'there is no word to search for in "#"']);
  expect((await find({ q: "x", channel: "Not A Channel" })).status).toBe(400);
  // Searching is reading: it changes nothing, not even what the human has seen.
  expect(d.db.query("SELECT count(*) AS n FROM wakes WHERE agent = 'human' AND status = 'taken'").get()).toEqual({ n: 0 });
});

test("another site can't write through the page, and a foreign hostname can't reach it", async () => {
  const { d, url, send } = await open();
  // A plain HTML form on another site can only send these content types, and can't set headers.
  const form = await fetch(`${url}/api/post`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ body: "from a form" }) });
  expect(form.status).toBe(403);
  expect((await send("/api/post", { body: "from a script elsewhere" }, { origin: "https://elsewhere.example" })).status).toBe(403);
  // Bound to this machine, the page answers only to this machine's names (DNS rebinding).
  expect((await fetch(url, { headers: { host: "elsewhere.example" } })).status).toBe(404);
  expect((await send("/api/post", { body: "rebound" }, { host: "elsewhere.example" })).status).toBe(404);
  expect(count(d)).toBe(0);
  expect((await send("/api/post", { body: "from the page" }, { origin: url })).status).toBe(200);
  expect(count(d)).toBe(1);
});

test("the command listens on this machine only unless told otherwise, and only for the human", async () => {
  const d = await mk({ agents: ["pike"] });
  const proc = Bun.spawn(["bun", CLI, "serve", "--port", "0"], { env: { ...process.env, DAZZLE_DIR: d.dir }, stdout: "pipe", stderr: "pipe" });
  const first = new TextDecoder().decode((await proc.stdout.getReader().read()).value);
  proc.kill();
  expect(first).toMatch(/http:\/\/127\.0\.0\.1:\d+/);
  expect(first).not.toContain("warning");

  const asAgent = await dz(d, ["serve", "--port", "0"], { as: "pike" });
  expect(asAgent.code).toBe(1);
  expect(asAgent.err).toContain("only the human");
});

test("an agent's page: what it is, what woke its run, the newest output, what it holds, its persona and runs", async () => {
  const { d, url, state } = await open();
  const get = async (path: string) => {
    const res = await fetch(url + path);
    return { status: res.status, ...((await res.json()) as any) };
  };
  const run = (status: string, summary: string | null) =>
    Number(d.db.run("INSERT INTO runs (agent, harness, started_at, ended_at, status, usd, summary) VALUES ('pike', 'command', ?, ?, ?, ?, ?)", [
      new Date(Date.now() - 600_000).toISOString(), status === "running" ? null : new Date().toISOString(), status, status === "running" ? null : 0.25, summary,
    ]).lastInsertRowid);
  const done = run("ok", "fixed the thing"), live = run("running", null);
  const ask = says("quagga", "@pike look at this", d);
  d.db.run("UPDATE wakes SET status = 'taken', run_id = ? WHERE agent = 'pike' AND source_msg = ?", [live, ask.id]);
  const out = paths(d.dir).run("pike", live, "jsonl");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(paths(d.dir).run("pike", live, "prompt"), "THE WHOLE PROMPT");
  writeFileSync(out, Array.from({ length: 70 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  const held = says("pike", "my task", d);
  board.claim(d.db, { name: "pike", human: false }, held.id);

  // The team list says what each agent is and which model it runs. What its role is for is the start
  // of its persona: two sentences from the first paragraph that isn't a heading.
  const persona = "# Builder\n\nYou are a builder on a software\nteam. You write the code. You work on a branch.\n\nMore.";
  writeFileSync(paths(d.dir).persona("pike"), persona);
  writeFileSync(paths(d.dir).persona("quagga"), "Just one line without a full stop");
  const team = (await state()).agents;
  expect(team.find((a: any) => a.name === "quagga")).toMatchObject({ kind: "lead", about: "Just one line without a full stop" });
  expect(team.find((a: any) => a.name === "pike")).toMatchObject({ kind: "member", about: "You are a builder on a software team. You write the code.", run: live, model: expect.any(String) });

  const a = await get("/api/agent/pike");
  expect(a.woke).toEqual([{ reason: "mention", msg: expect.objectContaining({ id: ask.id, body: "@pike look at this" }) }]);
  expect([a.live.run.id, a.live.lines.length, a.live.omitted, a.live.lines.at(-1)]).toEqual([live, 30, 40, "line 70"]); // the tail, not the prompt
  expect(JSON.stringify(a)).not.toContain("THE WHOLE PROMPT");
  expect(a.holds.map((t: any) => t.id)).toEqual([held.id]);
  expect(a.persona).toBe(persona);
  expect(a.runs.map((r: any) => [r.id, r.summary, r.usd])).toEqual([[live, null, null], [done, "fixed the thing", 0.25]]);
  appendFileSync(out, "line 71\n");
  expect((await get("/api/agent/pike")).live.lines.at(-1)).toBe("line 71"); // asked again, it has the newest output

  const r = await get(`/api/run/${done}`);
  expect([r.run.id, r.run.summary, r.lines, r.prompt]).toEqual([done, "fixed the thing", [], undefined]);
  expect((await get(`/api/run/${live}`)).lines.at(-1)).toBe("line 71");
  expect((await get("/api/agent/quagga")).live).toBeNull(); // not running
  expect((await get("/api/agent/nobody")).status).toBe(400);
  expect((await get("/api/run/999")).status).toBe(400);
});

test("a run's page follows its log as it grows, is cut short or is replaced, and shows what a full read would", async () => {
  const { d, url } = await open();
  const event = (text: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\n";
  // The page asks with what it holds and joins the answer to it, here with the page's own function.
  const source = readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8");
  const joined = new Function(`${source.match(/^const joined = .*$/m)![0]} return joined;`)() as (had: any, t: any) => any;
  const item = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\n";
  for (const [harness, line] of [["claude-code", event], ["codex", item], ["command", (t: string) => t + "\n"]] as const) {
    const id = Number(d.db.run("INSERT INTO runs (agent, harness, started_at, status) VALUES ('pike', ?, ?, 'running')", [harness, new Date().toISOString()]).lastInsertRowid);
    const log = paths(d.dir).run("pike", id, "jsonl");
    mkdirSync(dirname(log), { recursive: true });
    // The agent's page and the run's page ask by turns, for 30 lines and for 300, each with what it holds and without.
    let short: any = {}, long: any = {}, sent = 0;
    const same = async (last?: string) => {
      const whole = transcript(d.db, d.dir, String(id), 300), end = transcript(d.db, d.dir, String(id), 30);
      if (last !== undefined) expect(whole.lines.at(-1)).toBe(last);
      const a = (await (await fetch(`${url}/api/agent/pike`)).json()) as any, r = (await (await fetch(`${url}/api/run/${id}`)).json()) as any;
      expect([a.live.lines, a.live.omitted]).toEqual([end.lines, end.omitted!]);
      expect([r.lines, r.omitted]).toEqual([whole.lines, whole.omitted!]);
      const more = (await (await fetch(`${url}/api/run/${id}?have=${long.have}`)).json()) as any;
      short = joined(short, ((await (await fetch(`${url}/api/agent/pike?have=${short.have}`)).json()) as any).live);
      long = joined(long, more);
      sent = more.lines.length;
      expect([short.lines, short.omitted]).toEqual([end.lines, end.omitted!]);
      expect([long.lines, long.omitted]).toEqual([whole.lines, whole.omitted!]);
    };
    await same(); // no log yet
    writeFileSync(log, "");
    await same();
    const zebra = Buffer.from(line("a zebra 🦓"));
    for (let i = 0; i < zebra.length; i += 5) {
      appendFileSync(log, zebra.subarray(i, i + 5)); // a line half written, and cut inside a character
      await same();
    }
    await same("a zebra 🦓");
    appendFileSync(log, Array.from({ length: 400 }, (_, i) => line(`step ${i}`)).join("") + "\n");
    await same("step 399"); // more than the page shows, since it last asked
    await same();
    expect(sent).toBe(0); // no news, no lines
    appendFileSync(log, line("one more"));
    await same("one more");
    expect(sent).toBe(1);
    appendFileSync(log, '{"text":');
    await same();
    appendFileSync(log, '""}\n'); // what a command prints can show half written, and be nothing once finished
    await same("one more");
    writeFileSync(log, line("cut short"));
    await same("cut short");
    writeFileSync(log, line("another log") + line("longer than the one before"));
    await same("longer than the one before");
    rmSync(log);
    await same();
    writeFileSync(log, line("back") + "no newline at the end");
    d.db.run("UPDATE runs SET status = 'ok' WHERE id = ?", [id]);
    const r = (await (await fetch(`${url}/api/run/${id}`)).json()) as any;
    expect([r.run.status, r.lines, r.omitted]).toEqual(["ok", ["back", "no newline at the end"], 0]);
  }
});

test("an agent's page shows the files in its notes folder, index.md first, and nothing from outside it", async () => {
  const { d, url } = await open();
  const notes = paths(d.dir).notes("pike");
  const get = async () => ((await (await fetch(`${url}/api/agent/pike`)).json()) as any).notes;
  expect(await get()).toEqual([]); // no folder yet

  mkdirSync(join(notes, "old"), { recursive: true });
  writeFileSync(join(notes, "ideas.md"), "Try caching the roster.\n");
  writeFileSync(join(notes, "index.md"), "# Where I am\n\nHalfway through the migration.\n");
  writeFileSync(join(notes, "old", "nested.md"), "not shown: only files directly in the folder");
  writeFileSync(join(d.root, "secret.txt"), "outside the notes folder");
  symlinkSync(join(d.root, "secret.txt"), join(notes, "link.md"));
  symlinkSync(paths(d.dir).secret, join(notes, "token.md"));
  expect(await get()).toEqual([
    { file: "index.md", text: "# Where I am\n\nHalfway through the migration.\n" },
    { file: "ideas.md", text: "Try caching the roster.\n" },
  ]);

  // Read again on every fetch, so an edit shows up with the page's next poll.
  appendFileSync(join(notes, "ideas.md"), "And a second idea.\n");
  expect((await get())[1].text).toBe("Try caching the roster.\nAnd a second idea.\n");
  // No path comes from the request: an agent that doesn't exist is an error, not a folder.
  for (const bad of ["../pike", "nobody"]) expect((await fetch(`${url}/api/agent/${encodeURIComponent(bad)}`)).status).toBeGreaterThanOrEqual(400);
});
