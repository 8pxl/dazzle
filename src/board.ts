// The board: messages, threads and their state, mentions, read cursors and search.
import type { Database } from "bun:sqlite";
import { getMeta, hasFts5, setMeta } from "./db";
import { fail } from "./dir";
import brief from "./guide/cleanup.md" with { type: "text" };
import { fmtTime, now } from "./time";
import { consume, enqueue } from "./wakes";

export type Msg = {
  id: number;
  thread_id: number;
  channel: string;
  author: string;
  body: string;
  reply_to: number | null;
  kind: "post" | "system";
  for_human: Kind | null; // what the sender said a message for the human is
  mentions: string[];
  created_at: string;
  state: string | null; // the thread's state, on every message of the thread
  claimed_by: string | null;
  tags: string[]; // the thread's tags, in order, on every message of the thread
  replies?: number; // in thread lists only, with the two below
  last_id?: number;
  last_at?: string;
};

/** What a message for the human is: a question needs them, an update tells them something is done. */
export type Kind = "question" | "update";
export const KIND_HELP = "--question for a decision or an action only the human can take, --update for a short note that something they asked for is done";

/** Who is acting. The human's `name` is their handle; in mentions and wakes they are always "human". */
export type Who = { name: string; human: boolean; run?: number | null };
const key = (w: Who) => (w.human ? "human" : w.name);

export type Team = { human: string; lead: string | null; active: Set<string>; all: Set<string> };

export function team(db: Database): Team {
  const rows = db.query("SELECT name, role, status FROM agents").all() as { name: string; role: string; status: string }[];
  const raw = getMeta(db, "formula");
  return {
    human: raw ? (JSON.parse(raw).human as string) : "human",
    lead: rows.find((a) => a.role === "lead" && a.status === "active")?.name ?? null,
    active: new Set(rows.filter((a) => a.status === "active").map((a) => a.name)),
    all: new Set(rows.map((a) => a.name)),
  };
}

// A message `m` with its thread's first message `r`, which carries the thread's state.
const COLUMNS = `SELECT m.id, m.thread_id, m.channel, m.author, m.body, m.reply_to, m.kind, m.for_human, m.mentions, m.created_at,
  r.state, r.claimed_by, (SELECT json_group_array(tag) FROM (SELECT tag FROM tags t WHERE t.thread_id = r.id ORDER BY tag)) AS tags`;
const JOIN = "messages m JOIN messages r ON r.id = m.thread_id";
const SELECT = `${COLUMNS} FROM ${JOIN}`;
const row = (r: any): Msg => ({ ...r, mentions: JSON.parse(r.mentions), tags: JSON.parse(r.tags) });

/** A tag as stored: lowercase, spaces as hyphens, a word of letters, digits, - and _. */
function cleanTag(s: string): string {
  const t = s.trim().toLowerCase().replace(/\s+/g, "-");
  return /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,39}$/u.test(t) ? t : fail(`"${s}" can't be a tag: use one word of letters, digits, - and _`);
}

/** Tags written as "bug, web app", one or more separated by commas. post and tag clean them. */
export const tagList = (s: string) => s.split(",").filter((t) => t.trim());

export function getMsg(db: Database, id: number): Msg {
  const r = Number.isInteger(id) ? db.query(`${SELECT} WHERE m.id = ?`).get(id) : null;
  return r ? row(r) : fail(`no message with ID ${id}`);
}

function cleanChannel(s: string): string {
  const c = s.replace(/^#/, "").toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,40}$/.test(c) ? c : fail(`"${s}" can't be a channel name: use lowercase letters, digits, - and _`);
}

/** @names in a body, resolved against the team. `@all` is every active agent; the human's handle is "human". */
export function resolveMentions(body: string, t: Team): { names: string[]; unknown: string[] } {
  const names = new Set<string>(), unknown = new Set<string>();
  for (const [, raw] of body.matchAll(/(?<![\w@/.`-])@([a-z][a-z0-9_-]*)/gi)) {
    const n = raw!.toLowerCase().replace(/[-_]+$/, "");
    if (n === "all") for (const a of t.active) names.add(a);
    else if (n === "lead") t.lead && names.add(t.lead);
    else if (n === "human" || n === t.human) names.add("human");
    else if (t.active.has(n)) names.add(n);
    else unknown.add(n);
  }
  return { names: [...names], unknown: [...unknown] };
}

/**
 * A system notice. `wake` names agents (or "human") who should be woken by it.
 * Outside `log` a notice starts an open thread, so it can be replied to, resolved and archived.
 * In `human` it is a question for the human. The row, its thread and its wakes land together or not
 * at all; inside another transaction this is a savepoint.
 */
export function notice(db: Database, channel: string, body: string, wake: string[] = []): number {
  return db.transaction(() => {
    const { lastInsertRowid } = db.run("INSERT INTO messages (thread_id, channel, author, body, kind, created_at, state, for_human) VALUES (0, ?, 'system', ?, 'system', ?, ?, ?)", [
      channel, body, now(), channel === "log" ? null : "open", channel === "human" ? "question" : null,
    ]);
    const id = Number(lastInsertRowid);
    db.run("UPDATE messages SET thread_id = id WHERE id = ?", [id]);
    for (const a of new Set(wake)) enqueue(db, a, "system", id);
    return id;
  })();
}

/** The audit log: a system message in the `log` channel. */
export const log = (db: Database, body: string, wake: string[] = []) => notice(db, "log", body, wake);

/**
 * Post a message or a reply, record its mentions and enqueue the wakes it causes. An agent's message
 * that reaches the human (in `human` or `updates`, or mentioning them) must say which kind it is; a
 * kind with no channel picks one: `human` for a question, `updates` for an update. A `note`, the
 * closing note of a resolve or the reason for a reopen, is an update where it reaches the human.
 * A `key` names one message its sender may send more than once, not knowing whether it arrived: it is
 * stored with the message, and a key that is already there gives back that message and does nothing else.
 */
export function post(db: Database, who: Who, o: { channel?: string; body: string; replyTo?: number; tags?: string[]; kind?: Kind; note?: boolean; key?: string }): Msg & { unknown: string[] } {
  const body = o.body.trim();
  if (!body) fail("the message is empty");
  return db
    .transaction(() => {
      const had = o.key && (db.query("SELECT CAST(substr(key, 6) AS INTEGER) AS id FROM meta WHERE key GLOB 'sent:*' AND value = ?").get(o.key) as { id: number } | null);
      if (had) return { ...getMsg(db, had.id), unknown: [] };
      const parent = o.replyTo === undefined ? null : getMsg(db, o.replyTo);
      const channel = parent ? parent.channel : cleanChannel(o.channel ?? (o.kind === "question" ? "human" : o.kind === "update" ? "updates" : "general"));
      const t = team(db);
      const { names, unknown } = resolveMentions(body, t);
      const reaches = channel === "human" || channel === "updates" || names.includes("human");
      const kind = who.human ? null : (o.kind ?? (o.note && reaches ? "update" : null));
      if (!who.human && !kind && reaches) fail(`this reaches the human, so say which kind it is: ${KIND_HELP}`);
      const { lastInsertRowid } = db.run(
        "INSERT INTO messages (thread_id, channel, author, body, reply_to, mentions, run_id, created_at, state, for_human) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [parent?.thread_id ?? 0, channel, who.name, body, parent?.id ?? null, JSON.stringify(names), who.run ?? null, now(), parent ? null : "open", kind],
      );
      const id = Number(lastInsertRowid);
      if (o.key) setMeta(db, `sent:${id}`, o.key);
      if (!parent) db.run("UPDATE messages SET thread_id = id WHERE id = ?", [id]);
      if (!parent) for (const tag of o.tags ?? []) db.run("INSERT OR IGNORE INTO tags (thread_id, tag) VALUES (?, ?)", [id, cleanTag(tag)]);

      // Who this wakes, and why. A later reason replaces an earlier one for the same person.
      const wakes = new Map<string, string>();
      if (who.human && t.lead) wakes.set(t.lead, "human");
      if (kind) wakes.set("human", "mention");
      if (parent && parent.kind === "post") wakes.set(t.all.has(parent.author) ? parent.author : "human", "reply");
      for (const n of names) wakes.set(n, "mention");
      wakes.delete(key(who));
      for (const [a, reason] of wakes) if (a === "human" || t.active.has(a)) enqueue(db, a, reason, id);
      return { ...getMsg(db, id), unknown };
    })
    .immediate();
}

/** The same messages, those sent with a key with that key. */
export function keyed<T extends { id: number }>(db: Database, msgs: T[]): (T & { key?: string })[] {
  const rows = db.query("SELECT m.value AS id, k.value AS key FROM json_each(?) m CROSS JOIN meta k ON k.key = 'sent:' || m.value").all(JSON.stringify(msgs.map((m) => m.id))) as { id: number; key: string }[];
  const keys = new Map(rows.map((r) => [r.id, r.key]));
  return msgs.map((m) => (keys.has(m.id) ? { ...m, key: keys.get(m.id) } : m));
}

/** Start a health clean-up: hand the lead the built-in brief. What follows is ordinary work on the board. */
export const cleanup = (db: Database, who: Who) => post(db, who, { body: `@lead ${brief}`, tags: ["cleanup"] });

// ---- thread state ----

const title = (m: Msg) => {
  const line = m.body.split("\n")[0]!;
  return `#${m.id} "${line.length > 60 ? line.slice(0, 57) + "..." : line}"`;
};

/**
 * Run a state change on the thread containing `id`. `change` returns the log line, or fails. A `note`
 * from `who` is posted as a reply in the same transaction, so the change and its note land together.
 */
function transition(db: Database, id: number, change: (root: Msg) => string, note?: { who: Who; body: string }): Msg {
  return db
    .transaction(() => {
      const root = getMsg(db, getMsg(db, id).thread_id);
      if (root.state === null) fail(`#${root.id} is a log entry, not a thread`);
      log(db, change(root));
      if (note) post(db, note.who, { body: note.body, replyTo: root.id, note: true });
      return getMsg(db, root.id);
    })
    .immediate();
}

function setState(db: Database, who: Who, root: Msg, state: string, claimedBy: string | null, extra = "") {
  db.run(`UPDATE messages SET state = ?, claimed_by = ?, state_by = ?, state_at = ?${extra} WHERE id = ?`, [state, claimedBy, who.name, now(), root.id]);
}

export function claim(db: Database, who: Who, id: number): Msg {
  return transition(db, id, (root) => {
    // The WHERE clause is the guarantee: of two concurrent claims, exactly one changes a row.
    const { changes } = db.run("UPDATE messages SET state = 'claimed', claimed_by = ?, state_by = ?, state_at = ? WHERE id = ? AND state = 'open' AND claimed_by IS NULL", [
      who.name, who.name, now(), root.id,
    ]);
    if (!changes) {
      if (root.state === "claimed") fail(root.claimed_by === who.name ? `you already hold #${root.id}` : `#${root.id} is already claimed by ${root.claimed_by}`);
      fail(`#${root.id} is ${root.state}. ${root.state === "resolved" ? `Reopen it first: dazzle reopen ${root.id}` : `Unarchive it first: dazzle archive ${root.id} --undo`}`);
    }
    return `${who.name} claimed ${title(root)}`;
  });
}

export function release(db: Database, who: Who, id: number): Msg {
  return transition(db, id, (root) => {
    if (root.state !== "claimed") fail(`#${root.id} isn't claimed`);
    if (root.claimed_by !== who.name && !who.human) fail(`#${root.id} is claimed by ${root.claimed_by}. Only they or the human can release it.`);
    setState(db, who, root, "open", null);
    return `${who.name} released ${title(root)}`;
  });
}

export function resolve(db: Database, who: Who, id: number, note: string): Msg {
  if (!note.trim()) fail("resolve needs a closing note: dazzle resolve ID 'what was done, and how to check it'");
  return transition(db, id, (root) => {
    if (root.state === "resolved") fail(`#${root.id} is already resolved`);
    if (root.state === "archived") fail(`#${root.id} is archived. Unarchive it first: dazzle archive ${root.id} --undo`);
    setState(db, who, root, "resolved", null);
    return `${who.name} resolved ${title(root)}`;
  }, { who, body: note });
}

export function reopen(db: Database, who: Who, id: number, why?: string): Msg {
  return transition(db, id, (root) => {
    if (root.state !== "resolved") fail(`#${root.id} is ${root.state}, not resolved`);
    setState(db, who, root, "open", null);
    return `${who.name} reopened ${title(root)}`;
  }, why?.trim() ? { who, body: why } : undefined);
}

export function archive(db: Database, who: Who, id: number, undo = false): Msg {
  return transition(db, id, (root) => {
    if (undo) {
      if (root.state !== "archived") fail(`#${root.id} isn't archived`);
      const { prev_state: prev } = db.query("SELECT prev_state FROM messages WHERE id = ?").get(root.id) as { prev_state: string | null };
      setState(db, who, root, prev ?? "open", root.claimed_by, ", prev_state = NULL");
      return `${who.name} unarchived ${title(root)}`;
    }
    if (root.state === "archived") fail(`#${root.id} is already archived`);
    setState(db, who, root, "archived", root.claimed_by, ", prev_state = state");
    return `${who.name} archived ${title(root)}`;
  });
}

/** Add tags to the thread containing `id`, or remove them. What changed is recorded in `log`. */
export function tag(db: Database, who: Who, id: number, tags: string[], remove = false): Msg {
  const words = [...new Set(tags.map(cleanTag))];
  if (!words.length) fail("name at least one tag");
  return db
    .transaction(() => {
      const root = getMsg(db, getMsg(db, id).thread_id);
      if (root.state === null) fail(`#${root.id} is a log entry, not a thread`);
      const sql = remove ? "DELETE FROM tags WHERE thread_id = ? AND tag = ?" : "INSERT OR IGNORE INTO tags (thread_id, tag) VALUES (?, ?)";
      const changed = words.filter((w) => db.run(sql, [root.id, w]).changes);
      if (changed.length) log(db, `${who.name} ${remove ? "untagged" : "tagged"} ${title(root)}: ${changed.join(", ")}`);
      return getMsg(db, root.id);
    })
    .immediate();
}

/** A message as text: a header line, then the body indented. */
export function fmtMsg(m: Msg & { new?: boolean; why?: string }): string {
  const head = [`#${m.id} ${m.channel}`, m.author, fmtTime(m.created_at)];
  if (m.reply_to) head.push(`re #${m.reply_to}`);
  else if (m.state) head.push(m.state === "claimed" ? `claimed by ${m.claimed_by}` : m.state);
  if (!m.reply_to && m.tags?.length) head.push(`tagged ${m.tags.join(", ")}`);
  if (m.replies !== undefined) head.push(`${m.replies} ${m.replies === 1 ? "reply" : "replies"}`);
  if (m.new) head.push("new");
  if (m.why) head.push(m.why);
  return `${head.join(" · ")}\n${m.body.replace(/^/gm, "  ")}`;
}

// ---- reading ----

export type Filter = {
  channel?: string;
  unread?: boolean;
  thread?: number;
  from?: string;
  since?: string; // ISO
  // read: list the threads in this state rather than messages. search: only matches in such threads.
  // "any" is every thread, which leaves out log entries.
  state?: "open" | "claimed" | "mine" | "resolved" | "archived" | "any";
  all?: boolean; // include archived threads
  tag?: string; // only messages in threads with this tag
  limit?: number;
};

/** The conditions a filter puts on `m`, a message, and `r`, the first message of its thread. */
function conditions(db: Database, who: Who, f: Filter, searching: boolean): { where: string[]; args: (string | number)[] } {
  const where: string[] = [], args: (string | number)[] = [];
  const and = (sql: string, ...a: (string | number)[]) => (where.push(sql), args.push(...a));
  if (f.channel) and("m.channel = ?", cleanChannel(f.channel));
  else if (f.thread === undefined && !searching) and("m.channel != 'log'");
  if (f.thread !== undefined) and("m.thread_id = ?", getMsg(db, f.thread).thread_id);
  else if (!f.all && f.state !== "archived") and("r.state IS NOT 'archived'");
  if (f.unread) and("m.author != ? AND m.id > coalesce((SELECT last_id FROM cursors c WHERE c.agent = ? AND c.channel = m.channel), 0)", who.name, key(who));
  if (f.from) and("m.author = ?", f.from.replace(/^@/, "").toLowerCase());
  if (f.tag) and("EXISTS (SELECT 1 FROM tags t WHERE t.thread_id = m.thread_id AND t.tag = ?)", cleanTag(f.tag));
  if (f.since) and("m.created_at >= ?", f.since);
  if (f.state && !searching) and("m.id = m.thread_id");
  if (f.state && f.state !== "mine" && f.state !== "any") and("r.state = ?", f.state);
  if (f.state === "any") and("r.state IS NOT NULL"); // a thread, in whatever state: not a log entry
  if (f.state === "mine") and("r.state = 'claimed' AND r.claimed_by = ?", who.name);
  return { where, args };
}

/**
 * Messages matching a filter, oldest first. `more` counts matches left out by the limit.
 * The `log` channel is left out unless asked for by name or by thread.
 * Archived threads are left out unless `all` is set or the thread is asked for by ID.
 */
export function read(db: Database, who: Who, f: Filter): { msgs: Msg[]; more: number } {
  const { where, args } = conditions(db, who, f, false);
  const cond = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = f.limit ?? 50;
  const { n } = db.query(`SELECT count(*) AS n FROM ${JOIN} ${cond}`).get(...args) as { n: number };
  // Unread shows the oldest first so that nothing is skipped; everything else shows the latest.
  const order = f.unread ? "ASC" : "DESC";
  // Thread lists carry the reply count and the latest activity, and are ordered by that activity.
  const threads = f.state
    ? `, (SELECT count(*) FROM messages x WHERE x.thread_id = m.id AND x.id != m.id) AS replies,
         (SELECT max(x.id) FROM messages x WHERE x.thread_id = m.id) AS last_id,
         (SELECT x.created_at FROM messages x WHERE x.thread_id = m.id ORDER BY x.id DESC LIMIT 1) AS last_at`
    : "";
  const msgs = (db.query(`${COLUMNS}${threads} FROM ${JOIN} ${cond} ORDER BY ${f.state ? "last_id" : "m.id"} ${order} LIMIT ?`).all(...args, limit) as any[]).map(row);
  if (!f.unread) msgs.reverse();
  return { msgs, more: n - msgs.length };
}

/**
 * A search as FTS5 query syntax. Words and "quoted phrases" must all appear (AND is allowed), OR
 * between two of them accepts either, and a trailing * matches any word that starts with what comes
 * before it. Every other character is plain text, so no search is a syntax error. Empty when there
 * is no word to look for.
 */
function ftsQuery(text: string): string {
  const out: string[] = [];
  for (const [, phrase, star, word] of text.matchAll(/"([^"]*)"?(\*?)|([^\s"]+)/g)) {
    if (word === "OR") {
      if (out.length && out.at(-1) !== "OR") out.push("OR");
      continue;
    }
    if (word === "AND") continue; // what words next to each other mean anyway
    const words = phrase ?? word!.replace(/\*+$/, "");
    if (/[\p{L}\p{N}]/u.test(words)) out.push(`"${words}"${phrase !== undefined ? star : word!.endsWith("*") ? "*" : ""}`);
  }
  if (out.at(-1) === "OR") out.pop();
  return out.join(" ");
}

type Hit = Msg & { snippet: string };

/**
 * Full-text search over message bodies, best match first, with the same filter as `read`. Unlike
 * `read` it covers the `log` channel unless a channel is named, and a state narrows it to the
 * matches in threads in that state. `snippet` is the matching passage on one line, each match
 * between the two `mark` strings.
 */
export function search(db: Database, who: Who, text: string, f: Filter = {}, mark: [string, string] = ["[", "]"]): { msgs: Hit[]; more: number } {
  if (!hasFts5(db))
    fail(`--search needs SQLite's FTS5 full-text search, and the SQLite this dazzle runs on (${sqliteVersion(db)}) doesn't have it. On macOS Bun uses the system's SQLite. Everything else works, and \`dazzle sql\` can still match text with LIKE.`);
  const query = ftsQuery(text);
  if (!query) fail(`there is no word to search for in "${text}"`);
  const { where, args } = conditions(db, who, f, true);
  const from = `FROM ${JOIN} JOIN messages_fts ON messages_fts.rowid = m.id
    WHERE messages_fts MATCH ?${where.map((w) => ` AND ${w}`).join("")}`;
  const { n } = db.query(`SELECT count(*) AS n ${from}`).get(query, ...args) as { n: number };
  const rows = db
    .query(`${COLUMNS}, snippet(messages_fts, 0, ?, ?, '…', 24) AS snippet ${from} ORDER BY rank, m.id DESC LIMIT ?`)
    .all(...mark, query, ...args, f.limit ?? 50) as any[];
  const msgs = rows.map((r) => ({ ...row(r), snippet: (r.snippet as string).replace(/\s+/g, " ").trim() }));
  return { msgs, more: n - msgs.length };
}

const sqliteVersion = (db: Database) => `version ${(db.query("SELECT sqlite_version() AS v").get() as { v: string }).v}`;

/**
 * Record that `who` has seen these messages: they stop counting as waiting, and with `cursors`
 * each channel's read position moves up to the newest one shown.
 */
export function markSeen(db: Database, who: Who, msgs: Msg[], cursors: boolean): void {
  if (!msgs.length) return;
  db.transaction(() => {
    consume(db, key(who), msgs.map((m) => m.id), who.run ?? null);
    if (!cursors) return;
    const top = new Map<string, number>();
    for (const m of msgs) top.set(m.channel, Math.max(top.get(m.channel) ?? 0, m.id));
    for (const [channel, id] of top) setCursor(db, key(who), channel, id);
  }).immediate();
}

export function setCursor(db: Database, agent: string, channel: string, id: number): void {
  db.run("INSERT INTO cursors (agent, channel, last_id) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET last_id = max(last_id, excluded.last_id)", [agent, channel, id]);
}

/**
 * The human's inbox, in two groups, each newest last and each with its own limit so neither crowds
 * out the other: questions, then updates (`update: true`), by the kind their sender gave them.
 */
export function inbox(db: Database, all: boolean, limit = 50): (Msg & { new: boolean; update: boolean })[] {
  const group = (kind: Kind) =>
    (db
      .query(
        `${COLUMNS}, EXISTS (SELECT 1 FROM wakes w WHERE w.agent = 'human' AND w.status = 'pending' AND w.source_msg = m.id) AS new FROM ${JOIN}
         WHERE m.for_human = ? ${all ? "" : "AND r.state IN ('open', 'claimed')"} ORDER BY m.id DESC LIMIT ?`,
      )
      .all(kind, limit) as any[])
      .reverse()
      .map((r) => ({ ...row(r), new: !!r.new, update: kind === "update" }));
  return [...group("question"), ...group("update")];
}

/** The human moves a message between their questions and their updates, when its sender filed it wrong. */
export function setKind(db: Database, who: Who, id: number, kind: Kind): Msg {
  if (kind !== "question" && kind !== "update") fail(`a message for the human is a question or an update, not "${kind}"`);
  return db
    .transaction(() => {
      const m = getMsg(db, id);
      if (!m.for_human) fail(`#${id} isn't a message for you`);
      db.run("UPDATE messages SET for_human = ? WHERE id = ?", [kind, id]);
      log(db, `${who.name} moved #${id} to ${kind === "update" ? "updates" : "questions"}`);
      return getMsg(db, id);
    })
    .immediate();
}
