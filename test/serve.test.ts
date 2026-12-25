// `dazzle serve`: what the page is given, and who is allowed to write through it.
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as board from "../src/board";
import { serve } from "../src/serve";
import { CLI, cleanup, type Dazzle, dz, mk, says } from "./helpers";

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
  expect(html).not.toContain("/*STATE*/null");

  // Everything the page loads comes from the binary: no CDN, no remote font, no remote script.
  const source = readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8");
  expect(source.match(/(?:src|href)=["']?(?:https?:)?\/\/|url\(["']?(?:https?:)?\/\/|@import/g)).toBeNull();
  for (const font of ["aspekta", "geist-mono"]) {
    const res = await fetch(`${url}/fonts/${font}.woff2`);
    expect(res.headers.get("content-type")).toBe("font/woff2");
    expect(new TextDecoder().decode((await res.arrayBuffer()).slice(0, 4))).toBe("wOF2");
  }
});

test("state lists threads in every state, and answers 204 until something changes", async () => {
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
  says("pike", "a reply", d, open1);
  const next = await fetch(`${url}/api/state?rev=${encodeURIComponent(s.rev)}`);
  expect(next.status).toBe(200);
  expect(((await next.json()) as any).threads.at(-1).id).toBe(open1); // latest activity last

  // Any message's ID gives its whole thread.
  const note = (d.db.query("SELECT id FROM messages WHERE body = 'finished'").get() as { id: number }).id;
  const thread = (await (await fetch(`${url}/api/thread/${note}`)).json()) as any[];
  expect(thread.map((m) => m.body)).toEqual(["done one", "finished"]);
});

test("state names the page the server sends, so a tab left open from an older build can tell", async () => {
  const { url, state } = await open();
  const s = await state();
  // Derived from the page itself: the same page gives the same build, a changed page a new one.
  expect(s.build).toBe(Bun.hash(readFileSync(join(import.meta.dir, "..", "src", "ui.html"), "utf8")).toString(36));
  expect((await state()).build).toBe(s.build);
  expect(await (await fetch(url)).text()).toContain(`"build":"${s.build}"`);
  // A tab that last polled a server on another build gets the full state, not a 204, even if the board is unchanged.
  const res = await fetch(`${url}/api/state?rev=${encodeURIComponent(s.rev.replace(s.build, "older"))}`);
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).build).toBe(s.build);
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

  const ask = board.post(d.db, { name: "pike", human: false }, { channel: "human", body: "Need a decision." }).id;
  expect((await state()).inbox.map((m: any) => [m.id, m.new])).toEqual([[ask, true]]);
  await send("/api/seen", { ids: [ask] });
  expect((await state()).inbox.map((m: any) => [m.id, m.new])).toEqual([[ask, false]]);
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
