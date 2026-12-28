// `dazzle serve`: what the page is given, and who is allowed to write through it.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("a question that may wait is held until the board changes, whoever changes it, and no client holds them all", async () => {
  const { d, url, send, state } = await open();
  const root = says("pike", "a thread", d).id;
  const ask = async (stop?: AbortSignal) => fetch(`${url}/api/state?wait&rev=${encodeURIComponent((await state()).rev)}`, { signal: stop });
  /** What a held question brings once `change` is made. Nothing but spaces may come before. */
  const told = async (change: () => unknown) => {
    const res = await ask(), parts = res.body!.pipeThrough(new TextDecoderStream() as any).getReader();
    expect((await parts.read()).value).toBe(" ");
    const t0 = performance.now();
    await change();
    let text = "";
    for (let part; !(part = await parts.read()).done; ) text += part.value;
    return { ...JSON.parse(text), took: performance.now() - t0 };
  };
  expect((await told(() => says("pike", "from another process", d))).threads.at(-1).body).toBe("from another process");
  expect((await told(() => send("/api/reply", { id: root, body: "from another tab" }))).threads.at(-1).id).toBe(root);
  const paused = await told(() => writeFileSync(paths(d.dir).paused, "")); // not on the board
  expect(paused.paused).toBe(true);
  expect(paused.took).toBeLessThan(4000);

  // Browsers allow six connections to a server: the fifth question is answered at once, until a tab with a held one is gone.
  const stop = new AbortController();
  const four = await Promise.all([1, 2, 3, 4].map(() => ask(stop.signal)));
  expect(four.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  expect((await ask()).status).toBe(204);
  stop.abort();
  await Bun.sleep(500);
  const again = await ask();
  expect(again.status).toBe(200);
  await again.body!.cancel();
});

test("pages told of the same news share one state, and none is given a state from before a write", async () => {
  const { d, url, send, state } = await open();
  const first = await state();
  const wait = () => fetch(`${url}/api/state?wait&rev=${encodeURIComponent(first.rev)}`);
  const held = await Promise.all([wait(), wait(), wait()]);
  says("pike", "news", d); // by another handle, as another process would
  const told = (await Promise.all(held.map((r) => r.json()))) as any[];
  expect(told.map((s) => s.threads.at(-1).body)).toEqual(["news", "news", "news"]);
  expect(new Set(told.map((s) => s.id)).size).toBe(1);
  expect(told[0].id).toBeGreaterThan(first.id);

  // Writes that leave the revision as it was, by another process and through the page: the next answer has them.
  const ask = board.post(d.db, { name: "pike", human: false }, { kind: "question", body: "Which one?" }).id;
  const was = await state();
  d.db.run("UPDATE agents SET role = 'lead' WHERE name = 'pike'");
  const now = await state();
  expect(now.rev).toBe(was.rev);
  expect(now.agents.find((a: any) => a.name === "pike").kind).toBe("lead");
  const moved = (await (await send("/api/kind", { id: ask, kind: "update" })).json()) as any;
  expect(moved.state.inbox.find((m: any) => m.id === ask).update).toBe(true);

  // A read that failed is not kept.
  d.db.run("ALTER TABLE tags RENAME TO gone");
  expect((await fetch(`${url}/api/state`)).status).toBe(500);
  d.db.run("ALTER TABLE gone RENAME TO tags");
  expect((await state()).threads.at(-1).id).toBe(ask);
});

test("lists get one line of each message, and the log only when asked, from the entry the page has", async () => {
  const { d, url, state } = await open();
  says("pike", "# A heading\n\nThe rest.", d);
  says("pike", "\n  \nOne line", d);
  board.post(d.db, { name: "pike", human: false }, { kind: "question", body: "Which one?\nA or B." });
  const s = await state();
  expect(s.threads.map((t: any) => t.body)).toEqual(["# A heading", "One line", "Which one?"]);
  expect(s.inbox.map((m: any) => m.body)).toEqual(["Which one?"]);
  expect(s.log).toBeUndefined();

  const log = async (after: number) => (await (await fetch(`${url}/api/log?after=${after}`)).json()) as any[];
  for (let i = 0; i < 250; i++) board.log(d.db, `entry ${i}`);
  const all = await log(0);
  expect([all.length, all.at(-1).body]).toEqual([200, "entry 249"]);
  board.log(d.db, "one more");
  expect((await log(all.at(-1).id)).map((m) => m.body)).toEqual(["one more"]);
});

test("threads fetched ahead of a tap: only the messages the page lacks, no long thread, and nothing is marked as seen", async () => {
  const { d, url, state } = await open();
  const one = says("pike", "one", d).id, huge = says("pike", "x".repeat(1_000_000), d).id, two = board.post(d.db, { name: "pike", human: false }, { kind: "question", body: "two?" }).id;
  const reply = board.post(d.db, { name: "pike", human: false }, { replyTo: one, body: "more" }).id;
  const ahead = async (ask: string) => ((await (await fetch(`${url}/api/ahead?threads=${ask}`)).json()) as any[]).map((m) => m.id);
  const all = `${one}-0,${huge}-0,${two}-0`;
  expect(await ahead(all)).toEqual([one, reply, two]);
  expect(await ahead(`${one}-${one},${two}-${two},999-0,x,`)).toEqual([reply]);
  expect((await state()).inbox.map((m: any) => m.new)).toEqual([true]);

  for (let i = 0; i < 3; i++) says("pike", "y".repeat(30_000), d); // each short enough, all together not
  const ids = (await state()).threads.slice(-3).map((t: any) => t.id);
  expect(await ahead(ids.map((id: number) => `${id}-0`).join())).toEqual(ids.slice(0, 2));
});

test("answers are gzipped only for a client that takes gzip, and hold the same", async () => {
  const { d, url } = await open();
  for (let i = 0; i < 20; i++) says("pike", `thread ${i}`, d);
  // Bun's fetch would undo the gzip itself.
  const get = async (path: string, accept: string) => {
    const res = await fetch(url + path, { headers: { "accept-encoding": accept }, decompress: false } as RequestInit);
    return { encoding: res.headers.get("content-encoding"), vary: res.headers.get("vary"), bytes: new Uint8Array(await res.arrayBuffer()) };
  };
  const text = (b: Uint8Array) => new TextDecoder().decode(b).replace(/"id":\d{10,},/, ""); // each state has its own id
  for (const path of ["/", "/api/state"]) {
    const plain = await get(path, "identity"), zipped = await get(path, "gzip, deflate");
    expect([plain.encoding, zipped.encoding, plain.vary, zipped.vary]).toEqual([null, "gzip", "accept-encoding", "accept-encoding"]);
    expect(text(Bun.gunzipSync(zipped.bytes))).toBe(text(plain.bytes));
    expect((await get(path, "br, gzip;q=0")).encoding).toBeNull();
  }
  expect((await get("/api/thread/1", "gzip")).encoding).toBeNull(); // too small to gain
  expect((await get("/fonts/aspekta.woff2", "gzip")).encoding).toBeNull(); // compressed already
});

test("a page that only takes what changed has what a full download gives, also after a restart", async () => {
  const { d, url, state } = await open();
  const again = serve(d.dir, { port: 0, host: "127.0.0.1" }); // the same board after a restart: it remembers no page
  servers.push(again);
  // The page's own function, so the two sides are tested together.
  const source = readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8").match(/^function patched\([\s\S]*?^}\nfunction sum\([\s\S]*?^}/m)![0];
  const patched = new Function(`${source}; return patched`)() as (was: any, j: any) => any;
  const pike = { name: "pike", human: false };
  const same = async (page: any) => {
    const strip = ({ id: _, ...rest }: any) => rest;
    expect(strip(page)).toEqual(strip(await state()));
  };
  const poll = async (was: any, at = url) => {
    const j = (await (await fetch(`${at}/api/state?rev=${encodeURIComponent(was.rev)}&have=${was.id}`)).json()) as any;
    const page = patched(was, structuredClone(j));
    await same(page);
    return { page, j };
  };

  const first = says("pike", "one", d).id, second = says("pike", "two", d).id;
  let page = await state();
  const old = page; // a second tab, which polls less often
  const steps: (() => unknown)[] = [
    () => says("pike", "a reply moves its thread to the end", d, first),
    () => board.claim(d.db, pike, second), // changes a row in the middle
    () => board.tag(d.db, pike, second, ["ui"]),
    () => board.post(d.db, pike, { kind: "question", body: "Which one?" }),
    () => board.resolve(d.db, pike, second, "done"),
    () => board.archive(d.db, pike, first),
    d.db.transaction(() => { for (let i = 0; i < 250; i++) board.post(d.db, pike, { kind: "update", body: `update ${i}` }); }), // more than the inbox shows, so old rows fall off
  ];
  for (const step of steps) {
    step();
    const { page: next, j } = await poll(page);
    expect(j.delta).toBeDefined();
    page = next;
  }
  await poll(old);
  // A write answers in the same way.
  const res = await fetch(`${url}/api/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: "mine", have: page.id }) });
  const { state: j } = (await res.json()) as any;
  expect(j.delta.threads.filter((row: unknown) => typeof row !== "number").length).toBe(1); // only the new thread is sent
  await same((page = patched(page, j)));

  // A wrong or lost change never reaches the reader: the page keeps the board it had, and the next poll brings all of it.
  const third = says("pike", "three", d).id;
  const good = (await (await fetch(`${url}/api/state?rev=&have=${page.id}`)).json()) as any;
  const wrong: Record<string, (j: any) => void> = {
    "a row changed": (j) => (j.delta.threads.at(-1).state = "claimed"),
    "a row missing": (j) => j.delta.threads.pop(),
    "two rows swapped": (j) => j.delta.threads.reverse(),
    "a row from the wrong place": (j) => (j.delta.threads[0] = 1),
    "a row that was never there": (j) => (j.delta.threads[0] = 9999),
    "a list missing": (j) => delete j.delta.threads,
  };
  for (const [what, spoil] of Object.entries(wrong)) {
    const bad = structuredClone(good);
    spoil(bad);
    const kept = patched(page, bad);
    expect([what, kept.threads]).toEqual([what, page.threads]);
    expect([what, (await poll(kept)).j.delta]).toEqual([what, undefined]);
  }
  // The same when the page's own board is not what the server remembers of it, as after a lost change.
  const stray = patched({ ...page, threads: page.threads.slice(1) }, structuredClone(good));
  expect((await poll(stray)).page.threads.at(-1).id).toBe(third);

  says("pike", "posted while it restarted", d);
  expect((await poll(page, `http://127.0.0.1:${again.port}`)).j.delta).toBeUndefined();
});

test("a changed list is what a full redraw gives, and rows that did not change keep their elements", () => {
  // The page's own function, on the few parts of the DOM it uses.
  type Node = { html: string; in: List | null; remove(): void; readonly nextSibling: Node | null };
  class List {
    childNodes: Node[] = [];
    set innerHTML(html: string) {
      this.childNodes = (html.match(/<p>.*?<\/p>/g) ?? []).map((html) => ({
        html, in: this as List | null,
        remove() { this.in?.childNodes.splice(this.in.childNodes.indexOf(this), 1); this.in = null; },
        get nextSibling(): Node | null { return this.in?.childNodes[this.in.childNodes.indexOf(this) + 1] ?? null; },
      }));
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    insertBefore(node: Node, at: Node | null) {
      node.remove();
      this.childNodes.splice(at ? this.childNodes.indexOf(at) : this.childNodes.length, 0, node);
      node.in = this;
    }
  }
  const source = readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8").match(/^function patchRows\([\s\S]*?^}/m)![0];
  const patchRows = new Function("mold", `${source}; return patchRows`)(new List()) as (el: List, was: unknown, rows: unknown) => boolean;
  const p = (letters: string) => [...letters].map((x) => `<p>${x}</p>`);
  const draw = (was: string) => { const el = new List(); el.innerHTML = p(was).join(""); return el; };
  const cases = { "a new row on top": ["abc", "xabc", 3], "a row changed": ["abc", "axc", 2], "a row changed and moved up": ["abcd", "xabd", 3], "a row gone": ["abc", "ac", 2],
    "the same rows in another order": ["abcd", "dcba", 4], "the same row twice": ["aab", "xaaab", 3], "one of two the same gone": ["aba", "ab", 2], "most of it at once": ["abcdef", "xfyyb", 2] } as const;
  for (const [what, [was, rows, stay]] of Object.entries(cases)) {
    const el = draw(was), before = [...el.childNodes];
    expect([what, patchRows(el, p(was), p(rows))]).toEqual([what, true]);
    expect([what, el.childNodes.map((n) => n.html)]).toEqual([what, p(rows)]);
    expect([what, el.childNodes.filter((n) => before.includes(n)).length]).toEqual([what, stay]);
  }
  // Left alone, for a full redraw: nothing stays, or was or becomes no list, or the rows are not one element each.
  for (const [was, rows] of [[p("abc"), p("xyz")], [p("abc"), []], [p("abc"), "<p>none</p>"], ["abc", p("abc")], [undefined, p("abc")], [p("ab"), p("abx")], [p("abc"), [...p("ab"), "<p>x</p><p>y</p>"]]]) {
    const el = draw("abc"), before = [...el.childNodes];
    expect(patchRows(el, was, rows)).toBe(false);
    expect(el.childNodes).toEqual(before);
  }
});

test("a row's HTML is made once, and again for a changed row, for anything else it shows, and on another day", () => {
  const source = readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8");
  const code = [/^const same = .*$/m, /^let day = .*$/m, /^function once\([\s\S]*?^}/m].map((part) => source.match(part)![0]).join("\n");
  const { once, setDay } = new Function(`${code}; return { once, setDay: (d) => (day = d) }`)() as { once: (make: (row: any, ...on: any[]) => string) => (row: any, ...on: any[]) => string; setDay: (d: string) => void };
  let made = 0;
  const html = once((row, here, to) => `${++made} ${row.body} ${here} ${to}`), row = { body: "one" }, twin = { body: "one" };
  setDay("Fri");
  expect(html(row, false, "")).toBe("1 one false ");
  expect(html(row, false, "")).toBe("1 one false ");
  expect(html({ ...row, body: "two" }, false, "")).toBe("2 two false ");
  expect(html(twin, false, "")).toBe("3 one false ");
  expect(html(row, true, "")).toBe("4 one true ");
  expect(html(row, true, "Updates")).toBe("5 one true Updates");
  setDay("Sat");
  expect(html(row, true, "Updates")).toBe("6 one true Updates");
  expect(html(row, true, "Updates")).toBe("6 one true Updates");

  // A thread fetched again: only the messages that did not change stay the same objects.
  const threads = new Map(), hold = new Function("threads", `${source.match(/^function hold\([\s\S]*?^}/m)![0]}; return hold`)(threads) as (id: number, msgs: unknown[]) => void;
  const was = [{ id: 1, tags: ["ui"] }, { id: 2, kind: "question" }, { id: 3, tags: [] }], now = [{ id: 1, tags: ["ui", "bug"] }, { id: 2, kind: "update" }, { id: 3, tags: [] }, { id: 4 }];
  hold(1, was);
  hold(1, structuredClone(now));
  expect(threads.get(1)).toEqual(now);
  expect(threads.get(1).map((m: unknown) => (was as unknown[]).includes(m))).toEqual([false, false, true, false]);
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

if (process.platform === "linux") test("the page is told a write is saved only once it is synced, and hears of a sync that failed", async () => {
  const { d, send } = await open();
  const failed = `${paths(d.dir).db}-wal-unsynced`; // while it is there, a sync empties the WAL and removes it
  writeFileSync(failed, "");
  const all = await Promise.all(["one", "two", "three"].map((body) => send("/api/post", { body })));
  expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
  expect(existsSync(failed)).toBe(false);
  mkdirSync(failed); // it can't be removed, as on a disk that goes on failing
  const lost = await send("/api/post", { body: "four" });
  expect(lost.status).toBe(500);
  expect(((await lost.json()) as any).error).toContain("on the board, so don't send it again");
  rmdirSync(failed);
  expect((await send("/api/post", { body: "five" })).status).toBe(200);
});

test("a message sent again with its key is posted once: after a refusal, at the same moment, and over a restart", async () => {
  const { d, url, send, state } = await open();
  const again = serve(d.dir, { port: 0, host: "127.0.0.1" }); // the same board, served by another process or after a restart
  servers.push(again);
  const to = async (at: string, path: string, body: unknown) => (await (await fetch(at + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
  const other = `http://127.0.0.1:${again.port}`;

  const post = { channel: "plans", body: "Shall we ship? @pike", key: "first-key-1" };
  expect((await send("/api/post", { ...post, channel: "Not A Channel" })).status).toBe(400); // a refusal uses up no key
  expect((await send("/api/post", post, { origin: "https://elsewhere.example" })).status).toBe(403);
  expect(count(d)).toBe(0);
  const one = await to(url, "/api/post", post), wakes = () => d.db.query("SELECT count(*) AS n FROM wakes").get();
  const woken = wakes();
  for (const at of [url, other]) expect((await to(at, "/api/post", post)).id).toBe(one.id);
  expect([count(d), wakes()]).toEqual([1, woken]); // and it wakes nobody twice

  const reply = { id: one.id, body: "Yes", key: "second-key-2" };
  const both = await Promise.all([url, other, url, other].map((at) => to(at, "/api/reply", reply)));
  expect(new Set(both.map((j) => j.id)).size).toBe(1);
  expect(count(d)).toBe(2);
  // The page finds its own message by the key, also when the answer to it was lost.
  expect(both[0].thread.map((m: any) => m.key)).toEqual([post.key, reply.key]);
  expect((await state()).threads.map((t: any) => t.key)).toEqual([post.key]);

  // The same words with another key, or with none, are another message.
  await to(url, "/api/reply", { ...reply, key: "third-key-33" });
  await to(url, "/api/reply", { id: one.id, body: "Yes" });
  expect(count(d)).toBe(4);
  for (const key of ["short", 12345678, "with a space", null]) expect((await send("/api/reply", { ...reply, key })).status).toBe(400);
  expect(count(d)).toBe(4);
});

test("a press shows at once, and the page ends on what the board has: also when it is refused, lost, late or overtaken", async () => {
  const { d, url, state } = await open();
  const pike = { name: "pike", human: false }, kei = { name: "kei", human: true };
  const source = readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8");
  const code = [/^function patched[\s\S]*?^const take = .*$/m, /^const lastOf = .*$/m, /^function hold\([\s\S]*?^}/m, /^const asking = .*$/m, /^async function fetchThread\([\s\S]*?^}/m, /^\/\/ ---- presses on their way[\s\S]*?(?=^\/\/ ---- header)/m, /^let failed = 0;[\s\S]*?(?=^const VIEWS)/m, /^async function write\([\s\S]*?^}/m].map((part) => source.match(part)![0]).join("\n");
  // A line on which a press waits at `gate`, and is then lost before or after the server has it when `cut` says so.
  const posts: string[] = [];
  let gate: Promise<unknown> | undefined, cut = "", looked = 0, meanwhile = async () => {};
  const line = async (path: string, init: RequestInit = {}) => {
    if (init.method !== "POST") {
      const res = await fetch(url + path, init);
      looked++;
      await meanwhile();
      return res;
    }
    posts.push(path);
    await gate;
    const how = cut;
    cut = "";
    if (how === "before") throw new Error("lost");
    const res = await fetch(url + path, init);
    if (how === "after") throw new Error("lost");
    return res;
  };
  const threads = new Map<number, any[]>(), going = new Map<number, Promise<any>>(), drafts = new Map<number, any>(), field = { value: "" };
  const page = new Function("fetch", "threads", "going", "drafts", "field", "first", `let S = first, offline = false;
    const out = new Map(), route = () => ({}), esc = String, keep = (k, v) => (v ? drafts.set(k, v) : drafts.delete(k)), kept = (k) => drafts.get(k), formOf = () => ({ elements: { body: field } });
    ${code}
    function draw() { lay(); }
    return { press, said, take, draw, S: () => S, shown: (id) => (lay(), under(S.threads.find((t) => t.id === id)).state), pressed };`)(line, threads, going, drafts, field, await state()) as any;
  const { shown, press } = page, real = (id: number) => board.getMsg(d.db, id).state;
  const poll = async () => (page.take(page.S(), await state()), page.draw());
  const start = async (body: string) => {
    const { id } = says("pike", body, d);
    threads.set(id, (await (await fetch(`${url}/api/thread/${id}`)).json()) as any[]);
    await poll();
    posts.length = looked = 0;
    return id;
  };
  /** Once nothing waits any more the page shows the board, to the letter. */
  const settled = async (id: number) => {
    for (let i = 0; i < 100 && [...page.pressed].some((p: any) => p.lost); i++) await Bun.sleep(10);
    await poll();
    expect([shown(id), going.size, [...page.pressed].every((p: any) => p.error)]).toEqual([real(id), 0, true]);
    const { id: _, ...now } = await state(), { id: __, ...held } = page.S();
    expect(held).toEqual(now);
  };
  const held = () => {
    const hold = Promise.withResolvers<void>();
    gate = hold.promise;
    return hold.resolve;
  };

  // Each shows before the server has it, an answer from before it changes nothing, and what the server sent is not written in.
  const a = await start("A task");
  for (const [act, to, body] of [["resolve", "resolved", "Done: see the log."], ["reopen", "open", ""], ["archive", "archived", ""]] as const) {
    const go = held(), old = await state(), was = real(a)!, done = press(act, a, to, body);
    page.take(page.S(), old);
    expect([shown(a), real(a), page.S().threads.find((t: any) => t.id === a).state]).toEqual([to, was, was]);
    go();
    await done;
    expect([shown(a), real(a), page.pressed.size]).toEqual([to, to, 0]);
  }

  // Archive behind Resolve: in order. When Resolve is refused, neither happens, and both say why.
  for (const refused of [false, true]) {
    const b = await start("Two presses"), go = held();
    if (refused) board.resolve(d.db, pike, b, "Theirs");
    drafts.set(b, { body: "My note" });
    field.value = "My note";
    const both = [press("resolve", b, "resolved", "My note"), press("archive", b, "archived", "")];
    expect(shown(b)).toBe("archived");
    go();
    await Promise.all(both);
    await settled(b);
    expect([real(b), posts, field.value, drafts.has(b)]).toEqual(refused ? ["resolved", ["/api/resolve"], "My note", true] : ["archived", ["/api/resolve", "/api/archive"], "", false]);
    expect([page.said(b, false), page.said(b, true).slice(0, 8)]).toEqual(refused ? [`#${b} is already resolved`, "Not sent"] : ["", ""]);
  }

  // No answer: the thread says whether it was carried out, in one look, also while the board changes all the time. Nothing is sent twice.
  meanwhile = async () => { says("pike", "Something else", d); await poll(); };
  for (const how of ["before", "after"]) {
    const c = await start(`Lost ${how}`);
    drafts.set(c, { body: (field.value = "The note") });
    cut = how;
    await press("resolve", c, "resolved", "The note");
    await settled(c);
    const there = how === "after";
    expect([posts, looked, real(c), field.value, drafts.has(c)]).toEqual([["/api/resolve"], 1, there ? "resolved" : "open", there ? "" : "The note", !there]);
    expect(page.said(c, false)).toBe(there ? "" : "No answer came, and it is not on the board.");
    if (there) continue;
    board.resolve(d.db, kei, c, "The note"); // it arrives late, after all
    await poll();
    threads.set(c, (await (await fetch(`${url}/api/thread/${c}`)).json()) as any[]);
    page.draw();
    expect([field.value, drafts.has(c), page.said(c, false)]).toEqual(["", false, ""]);
  }
  meanwhile = async () => {};

  // Resolved by someone else and ours lost: the state is right, but the note is not there, and that is said.
  const e = await start("Raced"), go = held();
  cut = "before";
  const race = press("resolve", e, "resolved", "My note");
  board.resolve(d.db, pike, e, "Theirs");
  go();
  await race;
  await settled(e);
  expect(page.said(e, false)).toContain("not on the board");
  await press("archive", e, "archived", ""); // the reader goes on from there
  await settled(e);
  expect([real(e), page.said(e, true)]).toEqual(["archived", ""]);

  // What someone else does meanwhile wins over what was assumed, at once.
  const f = await start("Contested"), on = held(), ours = press("resolve", f, "resolved", "Ours");
  board.archive(d.db, pike, f);
  await poll();
  expect(shown(f)).toBe("archived");
  on();
  await ours;
  await settled(f);

  // Behind a reply that gets no answer it is not sent.
  const g = await start("Reply first");
  going.set(g, Bun.sleep(20).then(() => ({ error: "Could not reach dazzle serve." })));
  const behind = press("archive", g, "archived", "");
  expect(shown(g)).toBe("archived");
  await behind;
  await settled(g);
  expect([posts, real(g)]).toEqual([[], "open"]);

  // A thread that is gone: one look, and that is said.
  const h = await start("Gone");
  cut = "before";
  d.db.run("DELETE FROM messages WHERE id = ?", [h]);
  await press("archive", h, "archived", "");
  await Bun.sleep(100);
  page.draw();
  expect([looked, page.said(h, true)]).toEqual([1, "No answer came, and it is not on the board."]);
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

test("once a line that died is back, the page asks again what was stuck, with its key, and a server that is only slow once", async () => {
  const { url } = await open();
  const ws = new WebSocket(`${url.replace("http", "ws")}/api/alive`);
  await new Promise((opened, no) => ((ws.onopen = opened), (ws.onerror = no)));
  ws.close();

  const source = readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8").match(/^let failed = 0;[\s\S]*?(?=^const VIEWS)/m)![0];
  const asked: { path: string; body?: string; answer: (r: Response) => void }[] = [];
  let up = false;
  /** Answers only when told to. */
  const line = (path: string, init: RequestInit) =>
    new Promise<Response>((answer, no) => {
      asked.push({ path, body: init.body as string, answer });
      init.signal!.addEventListener("abort", () => no(init.signal!.reason));
    });
  /** Opens while the line is up. */
  class Socket {
    onopen = () => {};
    onclose = () => {};
    constructor() { setTimeout(() => (up ? this.onopen() : this.close())); }
    close() { setTimeout(() => this.onclose()); }
  }
  const page = new Function("fetch", "WebSocket", "location", `let offline = true; ${source}; return { ask, probe }`)(line, Socket, { origin: url }) as { ask: (...of: any[]) => Promise<any>; probe: () => void };
  const { ask } = page, probe = () => (page.probe(), Bun.sleep(50));

  const post = ask("/api/reply", undefined, { method: "POST", body: "with its key" }), stop = new AbortController();
  const poll = ask("/api/state", stop).catch((e) => e);
  await Bun.sleep(5);
  await probe();
  expect(asked.length).toBe(2); // the line is still dead: nothing is dropped
  up = true;
  await probe();
  expect(await poll).toBe("stuck"); // the poll asks anew by itself
  expect(asked.map((q) => [q.path, q.body])).toEqual([["/api/reply", "with its key"], ["/api/state", undefined], ["/api/reply", "with its key"]]);
  await Bun.sleep(5);
  await probe();
  expect(asked.length).toBe(3); // the server answers small questions, so it is slow, and gets its time
  asked[2]!.answer(Response.json({ id: 1 }));
  expect((await post).data).toEqual({ id: 1 });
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
  // A full stop inside a word ends no sentence, and a second sentence without an end is left out.
  for (const [text, about] of [["Runs v1.2, e.g. as a daemon. Then stops.", "Runs v1.2, e.g. as a daemon."], ["One. A second without an end", "One."]] as const) {
    writeFileSync(paths(d.dir).persona("quagga"), text);
    expect((await state()).agents.find((a: any) => a.name === "quagga").about).toBe(about);
  }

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

test("an agent's page is sent only the parts that changed, and holds what a full answer gives", async () => {
  const { d, url } = await open();
  const again = serve(d.dir, { port: 0, host: "127.0.0.1" }); // the same board after a restart
  servers.push(again);
  const run = (agent: string) => Number(d.db.run("INSERT INTO runs (agent, harness, started_at) VALUES (?, 'command', ?)", [agent, new Date().toISOString()]).lastInsertRowid);
  const live = run("pike"), log = paths(d.dir).run("pike", live, "jsonl"), note = join(paths(d.dir).notes("pike"), "index.md");
  run("quagga");
  for (const file of [log, note]) mkdirSync(dirname(file), { recursive: true });
  writeFileSync(log, "a line\n");

  // The page's own code, on a line the test can cut, slow down or lead to another server.
  const PARTS = ["woke", "holds", "persona", "notes", "runs"], pike = "/api/agent/pike", quagga = "/api/agent/quagga";
  let sent: any;
  const to = (at: string) => async (path: string) => Response.json((sent = await (await fetch(at + path)).json()));
  let line: (path: string) => Promise<Response> = to(url);
  const source = readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8").match(/^const pages = new Map[\s\S]*?^async function fetchPage\([\s\S]*?^}/m)![0];
  const { pages, fetchPage } = new Function("S", "route", "draw", "ask", `${source}; return { pages, fetchPage }`)({}, () => ({}), () => {}, async (path: string) => { const res = await line(path); return { ok: res.ok, data: await res.json() }; }) as { pages: Map<string, any>; fetchPage: (path: string) => Promise<void> };
  /** The page now holds what a full answer gives. */
  const same = async (path: string) => {
    const { live: { from: _, ...live }, parts: _names, ...page } = pages.get(path).data, { parts: _same, ...full } = (await (await fetch(url + path)).json()) as any;
    expect(PARTS.filter((k) => !(k in full))).toEqual([]);
    expect({ ...page, live }).toEqual(full);
  };
  /** Asks as the page does, and gives the parts that were sent. */
  const ask = async (path: string) => {
    await fetchPage(path);
    await same(path);
    return PARTS.filter((k) => k in sent);
  };

  expect(await ask(pike)).toEqual(PARTS);
  const task = says("pike", "a task", d).id;
  const steps: [string[], () => unknown][] = [
    [[], () => appendFileSync(log, "news\n")],
    [["persona"], () => writeFileSync(paths(d.dir).persona("pike"), "Builds.")],
    [["notes"], () => writeFileSync(note, "one")],
    [["notes"], () => writeFileSync(note, "two")],
    [["notes"], () => rmSync(note)],
    [["persona"], () => writeFileSync(paths(d.dir).persona("pike"), "")],
    [["holds"], () => board.claim(d.db, { name: "pike", human: false }, task)],
    [["runs"], () => d.db.run("UPDATE runs SET summary = 'half way' WHERE id = ?", [live])],
    [["woke"], () => d.db.run("INSERT INTO wakes (agent, reason, status, run_id, due_at) VALUES ('pike', 'timer', 'taken', ?, '')", [live])],
  ];
  for (const [parts, step] of steps) {
    step();
    expect([String(step), await ask(pike)]).toEqual([String(step), parts]);
  }

  // To another agent and back, with changes to both meanwhile.
  expect(await ask(quagga)).toEqual(PARTS);
  writeFileSync(paths(d.dir).persona("quagga"), "Leads.");
  writeFileSync(note, "three");
  expect(await ask(pike)).toEqual(["notes"]);
  expect(await ask(quagga)).toEqual(["persona"]);

  // An answer that arrives after a newer one is dropped.
  const left = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  line = async (path) => { const res = await to(url)(path); left.resolve(); await gate.promise; return res; };
  const late = fetchPage(pike);
  await left.promise;
  line = to(url);
  await ask(quagga);
  writeFileSync(note, "four");
  expect(await ask(pike)).toEqual(["notes"]);
  gate.resolve();
  await late;
  await same(pike);

  // After a restart still only what changed is sent; after a lost answer everything.
  line = to(`http://127.0.0.1:${again.port}`);
  writeFileSync(note, "five");
  await fetchPage(pike);
  expect(PARTS.filter((k) => k in sent)).toEqual(["notes"]);
  expect(pages.get(pike).data.notes[0].text).toBe("five");
  line = () => Promise.reject(new Error("lost"));
  await fetchPage(pike);
  expect(pages.get(pike).data.lost).toBe(true);
  line = to(url);
  expect(await ask(pike)).toEqual(PARTS);

  // A server of an older build knows no parts and sends them all. What the page held before it is then forgotten.
  line = async () => { const { parts: _, ...all } = (await (await fetch(url + pike)).json()) as any; return Response.json(all); };
  writeFileSync(note, "six");
  await ask(pike);
  line = to(url);
  expect(await ask(pike)).toEqual(PARTS);
});
