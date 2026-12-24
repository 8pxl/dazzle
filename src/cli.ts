#!/usr/bin/env bun
// Argument parsing and command dispatch. Each command opens the board, does one short thing, exits.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Agent, getAgent, hire, retire, token } from "./agents";
import * as board from "./board";
import { openDb } from "./db";
import { Fail, fail, findDir, paths } from "./dir";
import { appliedFormula, type Formula } from "./formula";
import { fmtTime, parseWhen } from "./time";
import { overBudget, waiting } from "./wakes";

type Args = { _: string[]; f: Record<string, string | true> };
type Cmd = { usage: string; about: string; bools?: string[]; vals?: string[]; run: (a: Args) => void | Promise<void> };
type Ctx = { dir: string; db: Database; who: board.Who; key: string; agent: Agent | null; formula: Formula };

let json = false;
let cached: Ctx | undefined;

/** The dazzle we're in and who is acting: an agent if the supervisor's variables are set, else the human. */
function ctx(): Ctx {
  if (cached) return cached;
  const dir = findDir();
  const db = openDb(paths(dir).db);
  const formula = appliedFormula(db);
  const name = process.env.DAZZLE_AGENT, tok = process.env.DAZZLE_TOKEN;
  let agent: Agent | null = null;
  if (name && tok) {
    if (tok !== token(dir, name)) fail("DAZZLE_TOKEN doesn't match DAZZLE_AGENT. Leave the DAZZLE_* variables as the supervisor set them.");
    agent = getAgent(db, name) ?? fail(`DAZZLE_AGENT=${name} is not an agent in this dazzle`);
    if (agent.status === "retired") fail(`${name} has been retired and can no longer use the board`);
  }
  const who = agent ? { name: agent.name, human: false, run: Number(process.env.DAZZLE_RUN) || null } : { name: formula.human, human: true };
  return (cached = { dir, db, who, key: agent ? agent.name : "human", agent, formula });
}

/** Agents can't write while the dazzle is paused or out of budget. The human always can. */
function writable(c: Ctx): Ctx {
  if (c.who.human) return c;
  if (existsSync(paths(c.dir).paused)) fail("the dazzle is paused, so nothing can be written until the human resumes it. End your run with `dazzle sleep`.");
  if (overBudget(c.db, c.formula)) fail("the dazzle is out of budget for today, so nothing can be written. End your run with `dazzle sleep`.");
  return c;
}

function humanOnly(c: Ctx, what: string): Ctx {
  return c.who.human ? c : fail(`only the human can run \`dazzle ${what}\``);
}

function emit(data: unknown, text: string): void {
  console.log(json ? JSON.stringify(data, null, 2) : text);
}

const msgId = (s: string | undefined): number => {
  const n = Number(s?.replace(/^#/, ""));
  return s && Number.isInteger(n) ? n : fail(s ? `expected a message ID, got "${s}"` : "missing the message ID");
};

/** Message text from the arguments, or from standard input when the text is `-`. */
async function textArg(a: Args, from: number, what = "the message text"): Promise<string> {
  const parts = a._.slice(from);
  if (parts.length === 1 && parts[0] === "-") return Bun.stdin.text();
  return parts.length ? parts.join(" ") : fail(`missing ${what}`);
}

function fmtMsg(m: board.Msg & { new?: boolean }): string {
  const head = [`#${m.id} ${m.channel}`, m.author, fmtTime(m.created_at)];
  if (m.reply_to) head.push(`re #${m.reply_to}`);
  else if (m.state) head.push(m.state === "claimed" ? `claimed by ${m.claimed_by}` : m.state);
  if (m.replies !== undefined) head.push(`${m.replies} ${m.replies === 1 ? "reply" : "replies"}`);
  if (m.new) head.push("new");
  return `${head.join(" · ")}\n${m.body.replace(/^/gm, "  ")}`;
}

const fmtMsgs = (msgs: board.Msg[], empty: string) => (msgs.length ? msgs.map(fmtMsg).join("\n") : empty);

function posted(m: board.Msg & { unknown: string[] }, verb: string): void {
  const woke = m.mentions.length ? ` Mentions: ${m.mentions.join(", ")}.` : "";
  const unknown = m.unknown.map((n) => `\nnote: @${n} isn't an active agent here, so it wakes no one`).join("");
  const { unknown: _, ...msg } = m;
  emit(msg, `${verb} #${m.id}${m.reply_to ? ` in thread #${m.thread_id}` : ""} (${m.channel}).${woke}${unknown}`);
}

const COMMANDS: Record<string, Cmd> = {
  init: {
    usage: "dazzle init [--template NAME | --from FILE_OR_URL]",
    about: "Create a dazzle in ./.dazzle from a built-in template (blank, software-team, research, personal-ops) or a shared formula.",
    vals: ["template", "from"],
    async run(a) {
      const { init } = await import("./setup");
      const { dir, did } = await init(process.cwd(), { template: a.f.template as string, from: a.f.from as string });
      emit({ dir, did }, `Created ${dir}\n${did.map((d) => `  ${d}`).join("\n")}\n\nNext:\n  1. Write the goal in .dazzle/GOAL.md\n  2. dazzle up --daemon\n  3. dazzle post 'what you want done'\n  4. dazzle inbox`);
    },
  },
  apply: {
    usage: "dazzle apply",
    about: "Make the dazzle match an edited dazzle.toml: update settings and rules, add seed agents. Never removes anything.",
    async run() {
      const c = humanOnly(ctx(), "apply");
      const { apply } = await import("./setup");
      const did = apply(c.db, c.dir);
      emit({ did }, did.length ? did.join("\n") : "Nothing to change.");
    },
  },
  goal: {
    usage: "dazzle goal [accept]",
    about: "Show the goal the team is working toward. `accept` makes the current GOAL.md the goal.",
    async run(a) {
      const c = ctx();
      const { acceptGoal, goalState } = await import("./setup");
      if (a._[0] === "accept") {
        const changed = acceptGoal(humanOnly(c, "goal accept").db, c.dir, c.who.name);
        return emit({ changed, goal: goalState(c.db, c.dir).record }, changed ? "Accepted. GOAL.md is now the goal." : "GOAL.md already matches the goal.");
      }
      if (a._[0]) fail(`unknown: dazzle goal ${a._[0]}. Did you mean \`dazzle goal accept\`?`);
      const g = goalState(c.db, c.dir);
      emit(g, `${g.record ?? "(no goal accepted yet)"}${g.changed && g.record !== null ? "\n\nGOAL.md differs from this. The human can accept it with `dazzle goal accept`." : ""}`);
    },
  },
  pause: {
    usage: "dazzle pause",
    about: "Stop all wakes and agent writes until `dazzle resume`. Running agents aren't killed.",
    run() {
      const c = humanOnly(ctx(), "pause");
      if (existsSync(paths(c.dir).paused)) return emit({ paused: true }, "Already paused.");
      writeFileSync(paths(c.dir).paused, "");
      board.log(c.db, `${c.who.name} paused the dazzle`);
      emit({ paused: true }, "Paused. Nothing wakes until `dazzle resume`.");
    },
  },
  resume: {
    usage: "dazzle resume",
    about: "Undo `dazzle pause`.",
    run() {
      const c = humanOnly(ctx(), "resume");
      if (!existsSync(paths(c.dir).paused)) return emit({ paused: false }, "Not paused.");
      rmSync(paths(c.dir).paused);
      board.log(c.db, `${c.who.name} resumed the dazzle`);
      emit({ paused: false }, "Resumed.");
    },
  },

  post: {
    usage: "dazzle post [-c CHANNEL] 'TEXT' | -",
    about: "Start a thread. The default channel is general. `-` reads the text from standard input.",
    vals: ["channel"],
    async run(a) {
      const c = writable(ctx());
      posted(board.post(c.db, c.who, { channel: a.f.channel as string, body: await textArg(a, 0) }), "Posted");
    },
  },
  reply: {
    usage: "dazzle reply ID 'TEXT' | -",
    about: "Reply to a message. This wakes that message's author.",
    async run(a) {
      const c = writable(ctx());
      posted(board.post(c.db, c.who, { replyTo: msgId(a._[0]), body: await textArg(a, 1) }), "Replied");
    },
  },
  human: {
    usage: "dazzle human 'TEXT' | -",
    about: "Post to the human's inbox. Always works, even when the dazzle is paused.",
    async run(a) {
      const c = ctx();
      posted(board.post(c.db, c.who, { channel: "human", body: await textArg(a, 0) }), "Posted");
    },
  },
  read: {
    usage: "dazzle read [-c CHANNEL] [--unread] [--thread ID] [--from NAME] [--since TIME] [--search TEXT]\n                   [--open | --mine | --resolved] [--all] [--limit N]",
    about:
      "Read the board. With no flags: the latest messages. --unread: what you haven't read, in every channel but log.\n" +
      "--open, --mine and --resolved list threads by state. Archived threads are hidden unless --all.\n" +
      "The log channel is shown only with -c log, --thread or --search.",
    bools: ["unread", "open", "mine", "resolved", "all"],
    vals: ["channel", "thread", "from", "since", "search", "limit"],
    run(a) {
      const c = ctx();
      const states = (["open", "mine", "resolved"] as const).filter((s) => a.f[s]);
      if (states.length > 1) fail("pass only one of --open, --mine and --resolved");
      const from = a.f.from as string | undefined;
      const f: board.Filter = {
        channel: a.f.channel as string,
        unread: !!a.f.unread,
        thread: a.f.thread ? msgId(a.f.thread as string) : undefined,
        from: from?.replace(/^@/, "") === "human" ? c.formula.human : from,
        since: a.f.since ? parseWhen(a.f.since as string, "--since", true).toISOString() : undefined,
        search: a.f.search as string,
        state: states[0],
        all: !!a.f.all,
        limit: a.f.limit ? Number(a.f.limit) || fail("--limit must be a number") : undefined,
      };
      const { msgs, more } = board.read(c.db, c.who, f);
      // A plain or --unread read moves your read position. A filtered one only clears what it showed.
      board.markSeen(c.db, c.who, msgs, !f.thread && !f.from && !f.since && !f.search && !f.state);
      if (f.thread && msgs.length) board.setCursor(c.db, c.key, `thread:${msgs[0]!.thread_id}`, msgs.at(-1)!.id);
      const tail = more ? `\n… ${more} ${f.unread ? "more unread: run this again" : "earlier not shown: raise --limit"}` : "";
      emit(msgs, fmtMsgs(msgs, f.unread ? "Nothing unread." : "No messages.") + tail);
    },
  },
  inbox: {
    usage: "dazzle inbox [--all]",
    about: "What the team needs from the human: the human channel and every @human mention. Resolve or archive a thread to clear it. --all includes those.",
    bools: ["all"],
    run(a) {
      const c = ctx();
      const msgs = board.inbox(c.db, !!a.f.all);
      if (c.who.human) board.markSeen(c.db, c.who, msgs, true);
      emit(msgs, fmtMsgs(msgs, "The inbox is empty."));
    },
  },
  claim: {
    usage: "dazzle claim ID [--release]",
    about: "Take a thread. Fails if someone else holds it. --release gives it back.",
    bools: ["release"],
    run(a) {
      const c = writable(ctx());
      const m = a.f.release ? board.release(c.db, c.who, msgId(a._[0])) : board.claim(c.db, c.who, msgId(a._[0]));
      emit(m, a.f.release ? `Released #${m.id}.` : `Claimed #${m.id}.`);
    },
  },
  resolve: {
    usage: "dazzle resolve ID 'CLOSING NOTE' | -",
    about: "Mark a thread resolved. The closing note is posted as a reply.",
    async run(a) {
      const c = writable(ctx());
      const m = board.resolve(c.db, c.who, msgId(a._[0]), await textArg(a, 1, "the closing note: say what was done and how to check it"));
      emit(m, `Resolved #${m.id}.`);
    },
  },
  reopen: {
    usage: "dazzle reopen ID ['WHY']",
    about: "Reopen a resolved thread.",
    async run(a) {
      const c = writable(ctx());
      const m = board.reopen(c.db, c.who, msgId(a._[0]), a._.length > 1 ? await textArg(a, 1) : undefined);
      emit(m, `Reopened #${m.id}.`);
    },
  },
  archive: {
    usage: "dazzle archive ID [--undo]",
    about: "Hide a thread from default reads without deleting it. --undo brings it back.",
    bools: ["undo"],
    run(a) {
      const c = writable(ctx());
      const m = board.archive(c.db, c.who, msgId(a._[0]), !!a.f.undo);
      emit(m, a.f.undo ? `Unarchived #${m.id}.` : `Archived #${m.id}.`);
    },
  },
  sql: {
    usage: 'dazzle sql "SELECT ..."',
    about: 'Run one read-only query over the board. Tables: agents, messages, wakes, runs. Columns: dazzle sql "SELECT sql FROM sqlite_master".',
    async run(a) {
      const c = ctx();
      const q = await textArg(a, 0, "the query");
      let rows: Record<string, unknown>[];
      const ro = openDb(paths(c.dir).db, { readonly: true });
      try {
        rows = ro.query(q).all() as Record<string, unknown>[];
      } catch (e) {
        return fail(`sql: ${(e as Error).message}${/readonly|read-only/i.test((e as Error).message) ? ". `dazzle sql` can only read." : ""}`);
      } finally {
        ro.close();
      }
      const cell = (v: unknown) => (v === null ? "" : String(v).replace(/\n/g, "\\n"));
      emit(rows, rows.length ? [Object.keys(rows[0]!).join(" | "), ...rows.map((r) => Object.values(r).map(cell).join(" | "))].join("\n") : "No rows.");
    },
  },

  hire: {
    usage: "dazzle hire --persona FILE [--name NAME] [--model MODEL] [--harness HARNESS]",
    about: "Lead only. Add an agent. It stays idle until something wakes it, so mention it with its first piece of work.",
    vals: ["persona", "name", "model", "harness"],
    run(a) {
      const c = writable(ctx());
      if (!c.who.human && c.agent?.role !== "lead") fail("only the lead can hire. Ask with @lead.");
      const file = (a.f.persona as string) ?? fail("hire needs --persona FILE: write the new agent's persona to a file first");
      if (!existsSync(file)) fail(`no persona file at ${resolve(file)}`);
      const agent = hire(c.db, c.dir, c.who.name, { persona: readFileSync(file, "utf8"), personaPath: file, name: a.f.name as string, model: a.f.model as string, harness: a.f.harness as string });
      emit(agent, `Hired ${agent.name}. It is idle until something wakes it: dazzle post '@${agent.name} ...'`);
    },
  },
  retire: {
    usage: "dazzle retire NAME 'WHY'",
    about: "Lead only. Retire an agent: its run stops, its claims are released, its history stays.",
    async run(a) {
      const c = writable(ctx());
      if (!c.who.human && c.agent?.role !== "lead") fail("only the lead can retire an agent. Ask with @lead.");
      const name = (a._[0] ?? fail("missing the agent's name")).replace(/^@/, "");
      retire(c.db, c.who.name, name, await textArg(a, 1, "the reason: dazzle retire NAME 'why'"));
      emit({ retired: name }, `Retired ${name}.`);
    },
  },
};

const GROUPS: [string, string[]][] = [
  ["Setup and ops (the human)", ["init", "apply", "goal", "pause", "resume"]],
  ["The board (everyone)", ["read", "post", "reply", "claim", "resolve", "reopen", "archive", "inbox", "human", "sql"]],
  ["The lead", ["hire", "retire"]],
];

function help(): string {
  const lines = ["dazzle: a persistent team of AI agents around one message board.", ""];
  for (const [title, names] of GROUPS) {
    lines.push(`${title}:`);
    for (const n of names) lines.push(`  ${COMMANDS[n]!.usage.replace(/\n\s*/g, " ")}`);
    lines.push("");
  }
  lines.push("Every command takes --json. `dazzle COMMAND --help` explains one command.");
  return lines.join("\n");
}

function parse(argv: string[], cmd: Cmd): Args {
  const a: Args = { _: [], f: {} };
  const bools = ["json", "help", ...(cmd.bools ?? [])], vals = cmd.vals ?? [];
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i]!.match(/^--?([a-z][a-z-]*)(?:=(.*))?$/s);
    if (!m || a.f["--"]) {
      a._.push(argv[i]!);
      continue;
    }
    const name = m[1] === "c" ? "channel" : m[1] === "h" ? "help" : m[1]!;
    if (bools.includes(name)) a.f[name] = true;
    else if (vals.includes(name)) a.f[name] = m[2] ?? argv[++i] ?? fail(`--${name} needs a value`);
    else fail(`unknown option ${argv[i]}\nusage: ${cmd.usage}`);
  }
  if (argv.includes("--")) fail("`--` isn't supported. Quote the text, or pass `-` to read it from standard input.");
  return a;
}

async function main(): Promise<void> {
  const [name, ...rest] = process.argv.slice(2);
  if (!name || ["help", "--help", "-h"].includes(name)) return console.log(help());
  const cmd = COMMANDS[name] ?? fail(`unknown command "${name}". Run \`dazzle --help\`.`);
  const a = parse(rest, cmd);
  if (a.f.help) return console.log(`usage: ${cmd.usage}\n\n${cmd.about}`);
  json = !!a.f.json;
  await cmd.run(a);

  // The footer: what arrived for you while you were busy. In --json mode it goes to stderr.
  if (!cached) return;
  const w = waiting(cached.db, cached.key);
  const n = w.reduce((sum, r) => sum + r.n, 0);
  const line = n ? `· ${n} new ${n === 1 ? "mention" : "mentions"} (${w.map((r) => r.channel).join(", ")})${cached.who.human ? ": dazzle inbox" : ""}` : cached.who.human ? "" : "· no new mentions";
  if (line && (!json || n)) (json ? console.error : console.log)(line);
}

main().catch((e) => {
  console.error(e instanceof Fail || !process.env.DAZZLE_DEBUG ? `error: ${e.message}` : e);
  process.exit(1);
});
