// `dazzle serve`: a small web app for watching the board and talking to the team as the human.
// One HTML file, two fonts, a handful of JSON routes. Everything it shows comes through the same
// board functions the CLI uses.
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { constants, crc32, deflateRawSync } from "node:zlib";
import { getAgent, roster } from "./agents";
import * as board from "./board";
import { getMeta, openDb, synced, version } from "./db";
import { Fail, fail, paths } from "./dir";
import aspekta from "./fonts/AspektaVF.woff2" with { type: "file" };
import geistMono from "./fonts/GeistMono.woff2" with { type: "file" };
import { agentConf, appliedFormula } from "./formula";
import { changed } from "./notice";
import { supervisorPid } from "./supervisor";
import { follow } from "./transcript";
import page from "./ui.html" with { type: "text" };
import { spentToday } from "./wakes";

const ui = page as unknown as string; // Bun's types call every .html import a bundle; imported as text it is a string
export const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const FONTS: Record<string, string> = { "/fonts/aspekta.woff2": aspekta, "/fonts/geist-mono.woff2": geistMono };
/** Which page this server sends. An open tab whose page differs reloads itself. */
const BUILD = Bun.hash(ui).toString(36);

const one = (db: Database, sql: string) => Object.values(db.query(sql).get() as Record<string, unknown>).join(".");

/** A short string that changes whenever anything the page shows could have changed. Every open tab asks for it every two seconds. */
function revision(db: Database, dir: string): string {
  return [
    one(db, "SELECT coalesce(max(id), 0) FROM messages"),
    one(db, "SELECT coalesce(max(id), 0) FROM runs"),
    one(db, "SELECT coalesce(group_concat(id), '') FROM runs WHERE status = 'running'"),
    one(db, "SELECT coalesce(max(id), 0) FROM wakes"),
    one(db, "SELECT count(*) FROM wakes WHERE status = 'pending'"),
    getMeta(db, "goal_at"),
    getMeta(db, "formula_at"),
    existsSync(paths(dir).paused) ? "p" : "",
    supervisorPid(dir) ?? "",
    BUILD,
  ].join("|");
}

/** What a list shows of a message: its first line that isn't blank. */
const line = (body: string) => body.split("\n").find((l) => l.trim()) ?? "";

let last = Date.now() * 1000; // the newest state's id; later states have higher ones, also after a restart
function state(db: Database, dir: string, rev = revision(db, dir)) {
  const f = appliedFormula(db);
  const human: board.Who = { name: f.human, human: true };
  return {
    id: ++last,
    rev,
    build: BUILD,
    dazzle: f.name,
    human: f.human,
    supervisor: supervisorPid(dir),
    paused: existsSync(paths(dir).paused),
    max_agents: f.max_agents,
    spent_today: spentToday(db),
    usd_per_day: f.usd_per_day ?? null,
    goal: getMeta(db, "goal"),
    rules: f.rules,
    agents: team(db, dir),
    // Only what the lists show: a thread's page asks for its messages, and the log's page for the log.
    threads: board.keyed(db, board.messages(db, human, { state: "any", all: true, limit: 500 }).map(({ id, channel, body, state, claimed_by, tags, replies, last_id, last_at }) => ({ id, channel, body: line(body), state, claimed_by, tags, replies, last_id, last_at }))),
    inbox: board.inbox(db, false, 200).map((m) => ({ ...m, body: line(m.body) })),
  };
}

/** Changes whenever a new state could differ in any way: with the board, the revision, the day (for the spend) or a persona's file. */
function source(db: Database, dir: string, rev: string): string {
  const names = db.query("SELECT name FROM agents WHERE status = 'active'").all() as { name: string }[];
  return [version(db), rev, new Date().toDateString(), ...names.map((a) => statSync(paths(dir).persona(a.name), { throwIfNoEntry: false })?.ctimeMs)].join("|");
}

/** The log's last 200 entries, those after `after` only: entries never change, so a page keeps the ones it has. */
const logAfter = (db: Database, after: number) => board.messages(db, { name: "", human: true }, { channel: "log", limit: 200 }).filter((m) => m.id > after);

const thread = (db: Database, id: number) => board.keyed(db, board.messages(db, { name: "", human: true }, { thread: id, limit: 5000 }));

const AHEAD_THREAD = 32_000, AHEAD_ALL = 64_000; // bytes, with 300 for each message beside its text
/**
 * Messages of threads a page may open next, asked for as "thread-last,…": those after the last one it holds.
 * Nothing of a thread that is long, or once the threads before it add up: that one is sent when it is opened.
 */
function ahead(db: Database, ask: string): board.Msg[] {
  let room = AHEAD_ALL;
  return ask.split(",").slice(0, 20).flatMap((one) => {
    const [id = 0, last = 0] = one.split("-").map(Number);
    const { size } = db.query("SELECT sum(length(CAST(body AS BLOB)) + 300) AS size FROM messages WHERE thread_id = ?").get(id) as { size: number | null };
    if (!size || size > Math.min(room, AHEAD_THREAD)) return [];
    room -= size;
    return thread(db, id).filter((m) => m.id > last);
  });
}

/** What a persona says the agent is for: the first two sentences of its first paragraph that isn't a heading. */
function about(persona: string): string {
  const first = persona.split(/\n\s*\n/).find((p) => p.trim() && !p.trim().startsWith("#")) ?? "";
  const text = first.replace(/\s+/g, " ").trim();
  // Anchored and read once: a search for each sentence starts again at every character of a list without a full stop.
  return text.match(/^.*?[.!?](?=\s|$)(?:.*?[.!?](?=\s|$))?/)?.[0] ?? text;
}

/** The roster, with what each agent is (lead, or its persona's name, such as builder), what that role is for, and its model. */
function team(db: Database, dir: string) {
  const f = appliedFormula(db);
  return roster(db).map((r) => {
    const a = getAgent(db, r.name)!, persona = paths(dir).persona(r.name);
    return {
      ...r,
      kind: a.role === "lead" ? "lead" : a.persona_path ? basename(a.persona_path, ".md") : "member",
      about: existsSync(persona) ? about(readFileSync(persona, "utf8")) : "",
      model: agentConf(f, a).model ?? "",
    };
  });
}

const NOTE_CHARS = 100_000; // a note longer than this is cut short on the page

/**
 * The files directly in an agent's notes folder, index.md first, read only. Names come from the
 * folder's own listing, never from the request, and links are left out of it.
 */
function notes(dir: string, name: string): { file: string; text: string }[] {
  const folder = paths(dir).notes(name);
  if (!existsSync(folder)) return [];
  const files = readdirSync(folder, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  files.sort((a, b) => Number(b === "index.md") - Number(a === "index.md") || a.localeCompare(b));
  return files.flatMap((file) => {
    try {
      const text = readFileSync(join(folder, file), "utf8");
      return [{ file, text: text.length > NOTE_CHARS ? `${text.slice(0, NOTE_CHARS)}\n\n… (${text.length - NOTE_CHARS} more characters)` : text }];
    } catch {
      return []; // gone since the listing
    }
  });
}

/**
 * One agent: what it is doing now and what woke it, the threads it holds, its persona, notes and runs.
 * All but the first seldom change, so `parts` names each by its content, and a part whose name the page
 * sends back in `held` is left out: it has that one. Nothing is remembered here.
 */
function agent(db: Database, dir: string, name: string, have: string | null, held: string[]) {
  const a = getAgent(db, name) ?? fail(`no agent named ${name}`);
  const now = team(db, dir).find((r) => r.name === name) ?? null;
  const woke = now?.run
    ? (db.query("SELECT reason, source_msg FROM wakes WHERE run_id = ? ORDER BY id").all(now.run) as { reason: string; source_msg: number | null }[]).map((w) => ({
        reason: w.reason,
        msg: w.source_msg ? board.getMsg(db, w.source_msg) : null,
      }))
    : [];
  const persona = paths(dir).persona(name);
  const all = {
    woke,
    holds: board.messages(db, { name, human: false }, { state: "mine", limit: 100 }),
    persona: existsSync(persona) ? readFileSync(persona, "utf8") : "",
    notes: notes(dir, name),
    runs: db.query("SELECT id, status, started_at, ended_at, usd, summary FROM runs WHERE agent = ? ORDER BY id DESC LIMIT 100").all(name),
  };
  const parts = Object.fromEntries(Object.entries(all).map((part) => [part[0], hash(part).toString(36)]));
  const news = Object.entries(all).filter(([k]) => !held.includes(parts[k]!));
  return { name, status: a.status, now, live: now?.run ? follow(db, dir, now.run, 30, have) : null, parts, ...Object.fromEntries(news) };
}

// The page's own thread filters: every state but archived, or one state. Like the index, it lists
// threads, so log entries (which repeat thread titles) are left out.
const STATES = new Set(["open", "claimed", "resolved", "archived"]);
/** Matches marked with \u0001 and \u0002, which the page escapes around and turns into highlights. */
function search(db: Database, q: URLSearchParams) {
  const state = q.get("state") ?? "";
  const f: board.Filter = { channel: q.get("channel") || undefined, state: STATES.has(state) ? (state as board.Filter["state"]) : "any", tag: q.get("tag") || undefined, limit: 100 };
  return board.search(db, { name: appliedFormula(db).human, human: true }, q.get("q") ?? "", f, ["\u0001", "\u0002"]);
}

type State = ReturnType<typeof state>;
/** What is remembered of a state a page was sent: a hash of each part, and of each row of a list. */
type Print = Record<string, unknown>;
type Made = { s: State; now: Print; sum: number; from: string };
const hash = (v: unknown) => Bun.hash(JSON.stringify(v));
const print = (s: State): Print => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, Array.isArray(v) ? v.map(hash) : hash(v)]));

/**
 * What changed in a state, for a page that has the state printed as `was`. In a list, a row the page
 * already has is given as its place in the old list, so the page ends up with the same rows in the same order.
 */
function delta({ s, now, sum }: Made, was: Print) {
  const d: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (Bun.deepEquals(now[k], was[k])) continue;
    const at = new Map(Array.isArray(v) ? (was[k] as unknown[]).map((h, i) => [h, i]) : []);
    d[k] = Array.isArray(v) ? v.map((row, i) => at.get((now[k] as unknown[])[i]) ?? row) : v;
  }
  return { delta: d, sum };
}
/** The page works this out from what it put together, and asks for the whole state if it differs. The same function is in ui.html. */
function sum(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  return h;
}

const HOLD_MS = 30_000; // how long a page's question waits for news
const HELD_PER_CLIENT = 4; // of the six connections a browser allows itself, so that the rest stay free for threads and posts

const takesGzip = (req: Request) => /\bgzip\b(?!\s*;\s*q=0(\.0*)?\s*(,|$))/i.test(req.headers.get("accept-encoding") ?? "");
/** Text, gzipped for a client that takes it: the one encoding browsers also take over plain http. Under 1 KB there is nothing to gain. */
function answer(req: Request, text: string, type: string, status = 200) {
  const headers: Record<string, string> = { "content-type": type, "cache-control": "no-store", vary: "accept-encoding" };
  if (text.length < 1000 || !takesGzip(req)) return new Response(text, { status, headers });
  return new Response(Bun.gzipSync(text), { status, headers: { ...headers, "content-encoding": "gzip" } });
}

// Gzip in pieces, for an answer that begins before its text is known: a space, more spaces, then the end.
// By hand, because zlib's own stream spends more CPU on one space than a new question costs.
const SPACE = deflateRawSync(" ", { finishFlush: constants.Z_SYNC_FLUSH }), GZIP_START = Buffer.concat([Bun.gzipSync("").subarray(0, 10), SPACE]);
function gzipEnd(spaces: number, text: string) {
  const all = Buffer.from(" ".repeat(spaces) + text), sums = Buffer.alloc(8);
  sums.writeUInt32LE(all.length, sums.writeUInt32LE(crc32(all)));
  return Buffer.concat([deflateRawSync(text), sums]);
}

export function serve(dir: string, o: { port: number; host: string }) {
  const db = openDb(paths(dir).db);
  const sent = new Map<number, Print>(); // the last 20 states sent, by id: enough for every open tab
  let made: Made | undefined;
  /**
   * The state now: only what changed for a page that says it has state `have`, if that one is remembered.
   * Pages are told of news together, so it is made once for all who ask before anything it is made from changes.
   */
  const news = (have = 0, rev = revision(db, dir)) => {
    const from = source(db, dir, rev), was = sent.get(have); // asked before the state is read: a write meanwhile counts as a later one
    if (made?.from !== from) {
      const s = state(db, dir, rev);
      made = { s, now: print(s), sum: sum(JSON.stringify(s)), from };
      if (sent.set(s.id, made.now).size > 20) sent.delete(sent.keys().next().value!);
    }
    return was ? delta(made, was) : made.s;
  };

  // One watch on the board for all held questions, while there are any. The bell rings when the board may have
  // changed, and every 2 s for what is not on the board: a pause, or the supervisor going down.
  const held = new Map<Request, string>(); // with the client's address
  let bell = Promise.withResolvers<void>(), watching = false;
  let heard: string | undefined; // the revision at the last bell, for all who waited for it
  const ring = () => ((heard = undefined), bell.resolve(), (bell = Promise.withResolvers()));
  const watchBoard = async () => {
    if (watching) return;
    watching = true;
    const clock = setInterval(ring, 2000);
    for (; held.size; ring()) await changed(dir, db, HOLD_MS);
    clearInterval(clock);
    watching = false;
  };
  /** Answers, gzipped, once the revision is no longer `rev`, or with nothing when the time is up. Until then a space, which JSON allows, says at every bell that the line is alive. */
  const hold = (req: Request, client: string, rev: string, have: number) => {
    const end = Date.now() + HOLD_MS;
    let spaces = 1;
    held.set(req, client);
    watchBoard();
    return new ReadableStream({
      start: (out) => out.enqueue(GZIP_START),
      async pull(out) {
        await bell.promise;
        if (!held.delete(req)) return;
        const now = (heard ??= revision(db, dir));
        if (now === rev && Date.now() < end) return held.set(req, client), out.enqueue(SPACE), void spaces++;
        out.enqueue(gzipEnd(spaces, now === rev ? "" : JSON.stringify(news(have, now))));
        out.close();
      },
      cancel: () => void held.delete(req), // the tab is gone
    });
  };

  return Bun.serve({
    hostname: o.host,
    port: o.port,
    idleTimeout: 255, // seconds, the most Bun takes: a tap on a connection still open saves a round trip
    websocket: { message() {} },
    async fetch(req, server) {
      const url = new URL(req.url);
      const json = (data: unknown, status = 200) => answer(req, JSON.stringify(data), "application/json", status);
      // Bound to this machine only, a request must also be addressed to this machine: that stops
      // another site from reaching the page through a hostname that resolves here.
      if (LOCAL.has(o.host) && !LOCAL.has(url.hostname)) return new Response("not found", { status: 404 });
      try {
        if (req.method === "GET") {
          if (url.pathname === "/") {
            // The first paint already has the board in it, so nothing loads in or shifts.
            const boot = JSON.stringify(news()).replace(/</g, "\\u003c");
            return answer(req, ui.replace("/*STATE*/null", () => boot), "text/html; charset=utf-8");
          }
          const font = FONTS[url.pathname];
          if (font) return new Response(Bun.file(font), { headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" } });
          if (url.pathname === "/api/state") {
            const rev = revision(db, dir), have = Number(url.searchParams.get("have"));
            if (rev !== url.searchParams.get("rev")) return json(news(have, rev));
            const client = url.searchParams.has("wait") && takesGzip(req) && server.requestIP(req)?.address;
            if (!client || [...held.values()].filter((c) => c === client).length >= HELD_PER_CLIENT) return new Response(null, { status: 204 });
            return new Response(hold(req, client, rev, have), { headers: { "content-type": "application/json", "cache-control": "no-store", "content-encoding": "gzip", "x-accel-buffering": "no" } }); // nginx: hand it on as it comes
          }
          if (url.pathname === "/api/alive" && server.upgrade(req)) return; // the page only wants to know whether it opens
          const m = url.pathname.match(/^\/api\/thread\/(\d+)$/);
          if (m) return json(thread(db, Number(m[1])));
          if (url.pathname === "/api/ahead") return json(ahead(db, url.searchParams.get("threads") ?? ""));
          if (url.pathname === "/api/log") return json(logAfter(db, Number(url.searchParams.get("after"))));
          if (url.pathname === "/api/search") return json(search(db, url.searchParams));
          const have = url.searchParams.get("have"); // the output lines the page already holds
          const who = url.pathname.match(/^\/api\/agent\/([a-z][a-z0-9_-]*)$/);
          if (who) return json(agent(db, dir, who[1]!, have, url.searchParams.get("parts")?.split(",") ?? []));
          const run = url.pathname.match(/^\/api\/run\/(\d+)$/);
          if (run) return json(follow(db, dir, Number(run[1]), 300, have));
          return new Response("not found", { status: 404 });
        }
        if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

        // Writes act as the human. Requiring JSON from our own origin keeps other sites' forms out.
        const origin = req.headers.get("origin");
        if (!req.headers.get("content-type")?.startsWith("application/json") || (origin && new URL(origin).host !== url.host)) return json({ error: "writes must come from this page" }, 403);
        const b = (await req.json()) as { channel?: string; body?: string; id?: number; note?: string; ids?: number[]; kind?: board.Kind; have?: number; key?: string };
        if (b.key !== undefined && (typeof b.key !== "string" || !/^[\w-]{8,64}$/.test(b.key))) fail("a key is 8 to 64 letters, digits, - and _");
        const human: board.Who = { name: appliedFormula(db).human, human: true };
        const id = () => b.id as number; // getMsg refuses anything that is not a message ID
        const act: Record<string, () => unknown> = {
          "/api/post": () => board.post(db, human, { channel: b.channel || "general", body: b.body ?? "", key: b.key }),
          "/api/cleanup": () => board.cleanup(db, human),
          "/api/reply": () => board.post(db, human, { replyTo: id(), body: b.body ?? "", key: b.key }),
          "/api/resolve": () => board.resolve(db, human, id(), b.body ?? ""),
          "/api/reopen": () => board.reopen(db, human, id(), b.body),
          "/api/archive": () => board.archive(db, human, id()),
          "/api/unarchive": () => board.archive(db, human, id(), true),
          "/api/kind": () => board.setKind(db, human, id(), b.kind as board.Kind),
          "/api/seen": () => board.markSeen(db, human, (b.ids ?? []).filter(Number.isInteger).map((n) => board.getMsg(db, n)), true),
        };
        const run = act[url.pathname];
        if (!run) return new Response("not found", { status: 404 });
        const result = run() as board.Msg | undefined;
        ring(); // the watch does not see what this process writes
        await synced(db);
        // Answer with the new state, and the thread just touched, so the page updates at once.
        return json({ state: news(b.have), id: result?.id, thread: result ? thread(db, result.id) : undefined });
      } catch (e) {
        if (e instanceof Fail) return json({ error: e.message }, 400);
        console.error(e);
        return json({ error: (e as Error).message }, 500);
      }
    },
  });
}
