#!/usr/bin/env bun
// Argument parsing and command dispatch. Each command opens the board, does one short thing, exits.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Agent, freshStart, getAgent, hire, retire, roster, token, workspace } from "./agents";
import * as board from "./board";
import { getMeta, openDb, sync } from "./db";
import { Fail, fail, findDir, paths, registered } from "./dir";
import { agentConf, appliedFormula, type Formula } from "./formula";
import memberGuide from "./guide/member.md" with { type: "text" };
import operatorGuide from "./guide/operator.md" with { type: "text" };
import { changed } from "./notice";
import { duration, fmtDuration, fmtTime, parseWhen } from "./time";
import { fromHuman, overBudget, pushable, setTimer, spentToday, waiting } from "./wakes";

type Args = { _: string[]; f: Record<string, string | true> };
type Cmd = { usage: string; about: string; bools?: string[]; vals?: string[]; run: (a: Args) => void | Promise<void> };
type Ctx = { dir: string; db: Database; who: board.Who; key: string; agent: Agent | null; formula: Formula };

let json = false;
/** Output meant for a program (--json, --id): the footer goes to stderr so stdout stays parseable. */
let machine = false;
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

/** Is this an agent's run that takes messages while it works, and hasn't slept yet? The supervisor pushes only to such a run. */
function live(c: Ctx): boolean {
  const run = c.agent && c.who.run;
  if (!run || !existsSync(paths(c.dir).run(c.agent!.name, run, "stdin"))) return false;
  return !!c.db.query("SELECT 1 FROM runs WHERE id = ? AND status = 'running' AND slept_at IS NULL").get(run);
}

function emit(data: unknown, text: string): void {
  if (cached) sync(cached.db); // whoever reads this may act on it before the command has exited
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

const fmtMsgs = (msgs: board.Msg[], empty: string) => (msgs.length ? msgs.map(board.fmtMsg).join("\n") : empty);

function kindArg(a: Args): board.Kind | undefined {
  if (a.f.question && a.f.update) fail("a message is a question or an update, not both");
  return a.f.question ? "question" : a.f.update ? "update" : undefined;
}

function posted(m: board.Msg & { unknown: string[] }, verb: string, idOnly: boolean): void {
  if (idOnly) {
    sync(cached!.db);
    machine = true;
    return console.log(m.id);
  }
  const woke = (m.reply_to || !m.tags.length ? "" : ` Tagged: ${m.tags.join(", ")}.`) + (m.mentions.length ? ` Mentions: ${m.mentions.join(", ")}.` : "");
  const unknown = m.unknown.map((n) => `\nnote: @${n} isn't an active agent here, so it wakes no one`).join("");
  const { unknown: _, ...msg } = m;
  emit(msg, `${verb} #${m.id}${m.reply_to ? ` in thread #${m.thread_id}` : ""} (${m.channel}).${woke}${unknown}`);
}

const COMMANDS: Record<string, Cmd> = {
  init: {
    usage: "dazzle init [--template NAME | --from FILE_OR_URL]",
    about:
      "Create a dazzle in ./.dazzle from a built-in template (blank, software-team, research, personal-ops) or a shared formula.\n" +
      "In a cloned repository that already has a .dazzle/, it keeps those files and sets up the state for this machine.",
    vals: ["template", "from"],
    async run(a) {
      const { init } = await import("./setup");
      const { dir, did, cloned } = await init(process.cwd(), { template: a.f.template as string, from: a.f.from as string });
      const next = [...(cloned ? [] : ["Write the goal in .dazzle/GOAL.md"]), "dazzle up --daemon", "dazzle post 'what you want done'", "dazzle inbox"];
      emit({ dir, did }, `${cloned ? "Set up the dazzle already in" : "Created"} ${dir}\n${did.map((d) => `  ${d}`).join("\n")}\n\nNext:\n${next.map((n, i) => `  ${i + 1}. ${n}`).join("\n")}`);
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
    usage: "dazzle post [-c CHANNEL] [--tag TAGS] [--question | --update] [--id] 'TEXT' | -",
    about:
      "Start a thread. The default channel is general. `-` reads the text from standard input.\n" +
      "--tag bug,web-app tags the new thread. --id prints only the new message's ID, for use in a script.\n" +
      `A message that reaches the human must say which kind it is: ${board.KIND_HELP}.`,
    bools: ["id", "question", "update"],
    vals: ["channel", "tag"],
    async run(a) {
      const c = writable(ctx());
      const tags = a.f.tag ? board.tagList(a.f.tag as string) : undefined;
      posted(board.post(c.db, c.who, { channel: a.f.channel as string, body: await textArg(a, 0), tags, kind: kindArg(a) }), "Posted", !!a.f.id);
    },
  },
  reply: {
    usage: "dazzle reply ID [--question | --update] [--id] 'TEXT' | -",
    about: "Reply to a message. This wakes that message's author. --id prints only the new message's ID.\nA reply that reaches the human says which kind it is, as for post.",
    bools: ["id", "question", "update"],
    async run(a) {
      const c = writable(ctx());
      posted(board.post(c.db, c.who, { replyTo: msgId(a._[0]), body: await textArg(a, 1), kind: kindArg(a) }), "Replied", !!a.f.id);
    },
  },
  human: {
    usage: "dazzle human --question | --update [--id] 'TEXT' | -",
    about: `Write to the human's inbox. Always works, even when the dazzle is paused. Say which kind it is: ${board.KIND_HELP}.`,
    bools: ["id", "question", "update"],
    async run(a) {
      const c = ctx();
      const kind = kindArg(a) ?? fail(`say which kind this is: ${board.KIND_HELP}`);
      posted(board.post(c.db, c.who, { body: await textArg(a, 0), kind }), "Posted", !!a.f.id);
    },
  },
  cleanup: {
    usage: "dazzle cleanup",
    about: "Start a health clean-up: post the lead a short brief to go over the instructions, the board, the agents and what the team built,\nand cut down what has piled up. The lead may start one itself when a look back says it is due.",
    run() {
      const c = writable(ctx());
      posted(board.cleanup(c.db, c.who), "Posted", false);
    },
  },
  read: {
    usage: "dazzle read [-c CHANNEL] [--unread] [--thread ID] [--from NAME] [--since TIME] [--search TEXT]\n                   [--tag TAG] [--open | --mine | --resolved] [--all] [--limit N]",
    about:
      "Read the board. With no flags: the latest messages. --unread: what you haven't read, in every channel but log.\n" +
      "--open, --mine and --resolved list threads by state. --tag TAG keeps only threads with that tag. Archived threads are hidden unless --all.\n" +
      "The log channel is shown only with -c log, --thread or --search.\n" +
      "--search: the best matches first, each with the passage that matched. Every word must appear;\n" +
      '"a phrase" matches those words together, OR accepts either side, and pre* matches words starting with pre.\n' +
      "The other flags narrow it; --open, --mine and --resolved keep the matches in threads in that state.",
    bools: ["unread", "open", "mine", "resolved", "all"],
    vals: ["channel", "thread", "from", "since", "search", "tag", "limit"],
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
        state: states[0],
        tag: a.f.tag as string | undefined,
        all: !!a.f.all,
        limit: a.f.limit ? Number(a.f.limit) || fail("--limit must be a number") : undefined,
      };
      const q = a.f.search as string | undefined;
      if (q !== undefined) {
        // A search shows only a passage of each match, so it marks nothing as read.
        const { msgs, more } = board.search(c.db, c.who, q, f);
        const tail = more ? `\n… ${more} more ${more === 1 ? "match" : "matches"}: raise --limit or narrow the search` : "";
        return emit(msgs, (msgs.length ? msgs.map((m) => board.fmtMsg({ ...m, body: m.snippet })).join("\n") : "No matches.") + tail);
      }
      const { msgs, more } = board.read(c.db, c.who, f);
      // A plain or --unread read moves your read position. A filtered one only clears what it showed.
      board.markSeen(c.db, c.who, msgs, !f.thread && !f.from && !f.since && !f.state && !f.tag);
      if (f.thread && msgs.length) board.setCursor(c.db, c.key, `thread:${msgs[0]!.thread_id}`, msgs.at(-1)!.id);
      const tail = more ? `\n… ${more} ${f.unread ? "more unread: run this again" : "earlier not shown: raise --limit"}` : "";
      emit(msgs, fmtMsgs(msgs, f.unread ? "Nothing unread." : "No messages.") + tail);
    },
  },
  inbox: {
    usage: "dazzle inbox [--all]",
    about:
      "What the team has for the human, in two groups, by the kind each sender gave: questions, then updates.\n" +
      "The human can move a misfiled one in the web app. Resolve or archive a thread to clear it. --all includes those.",
    bools: ["all"],
    run(a) {
      const c = ctx();
      const msgs = board.inbox(c.db, !!a.f.all);
      if (c.who.human) board.markSeen(c.db, c.who, msgs, true);
      const questions = msgs.filter((m) => !m.update), updates = msgs.filter((m) => m.update);
      emit(msgs, `Questions\n${fmtMsgs(questions, "Nothing is waiting on you.")}\n\nUpdates\n${fmtMsgs(updates, "No updates.")}`);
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
  tag: {
    usage: "dazzle tag ID TAG... [--remove]",
    about: "Tag the thread a message is in, with one or more words of your choosing. --remove takes the tags off.\nTags are lowercase; a space becomes a hyphen.",
    bools: ["remove"],
    run(a) {
      const c = writable(ctx());
      const m = board.tag(c.db, c.who, msgId(a._[0]), a._.slice(1).flatMap(board.tagList), !!a.f.remove);
      emit(m, `#${m.id} ${m.tags.length ? `is tagged ${m.tags.join(", ")}` : "has no tags"}.`);
    },
  },
  sql: {
    usage: 'dazzle sql "SELECT ..."',
    about: 'Run one read-only query over the board. Tables: agents, messages, tags, wakes, runs. Columns: dazzle sql "SELECT sql FROM sqlite_master".',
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

  transcript: {
    usage: "dazzle transcript NAME | RUN_ID [--tail N]",
    about: "Show a run in full: what the agent was told, then its reasoning, commands and output. A name means that agent's latest run. --tail N shows only the last N lines of the output.",
    vals: ["tail"],
    async run(a) {
      const c = ctx();
      const { fmtTranscript, transcript } = await import("./transcript");
      const tail = a.f.tail as string | undefined;
      if (tail !== undefined && !(/^\d+$/.test(tail) && Number(tail) > 0)) fail(`--tail needs a positive whole number, got "${tail}"`);
      const t = transcript(c.db, c.dir, a._[0] ?? fail("missing an agent name or run ID"), tail ? Number(tail) : undefined);
      emit(t, fmtTranscript(t));
    },
  },

  whoami: {
    usage: "dazzle whoami",
    about: "Who and where you are: name, whether you're the lead, your current run, workspace and notes folder.",
    run() {
      const c = ctx();
      if (!c.agent) return emit({ name: c.who.name, human: true, dazzle: c.formula.name, dir: c.dir }, `${c.who.name} (the human) in the dazzle "${c.formula.name}" at ${c.dir}`);
      const me = { name: c.agent.name, lead: c.agent.role === "lead", run: c.who.run ?? null, workspace: workspace(c.dir, c.agent.name, agentConf(c.formula, c.agent).workspace), notes: paths(c.dir).notes(c.agent.name), dazzle: c.formula.name, human: c.formula.human };
      emit(me, `${me.name}${me.lead ? " (the lead)" : ""} in the dazzle "${me.dazzle}"\nrun: ${me.run ?? "none"}\nworkspace: ${me.workspace}\nnotes: ${me.notes}\nhuman: @${me.human}`);
    },
  },
  wait: {
    usage: "dazzle wait [--mention | --thread ID] [--timeout DURATION]",
    about:
      "Block until something arrives for you, then print it. --thread waits for a new message in one thread.\n" +
      "--mention waits only for messages; without it a schedule or timer firing also returns.\n" +
      "With no --timeout it waits as long as it takes. If it is cut short, run it again: nothing is lost.",
    bools: ["mention"],
    vals: ["thread", "timeout"],
    async run(a) {
      const c = ctx();
      const me = c.key, t0 = Date.now();
      const limit = a.f.timeout ? duration(a.f.timeout as string, "--timeout") : Infinity;
      const thread = a.f.thread ? board.getMsg(c.db, msgId(a.f.thread as string)) : null;
      // In a thread, "new" means after the last thing you posted or read there.
      const seen = thread
        ? (c.db.query("SELECT max((SELECT coalesce(max(id), 0) FROM messages WHERE thread_id = ?1 AND author = ?2), (SELECT coalesce(max(last_id), 0) FROM cursors WHERE agent = ?3 AND channel IN (?4, ?5))) AS id").get(thread.thread_id, c.who.name, me, thread.channel, `thread:${thread.thread_id}`) as { id: number }).id
        : 0;
      for (;;) {
        // A wait can outlive its run, when the harness is killed. What it took then would reach nobody.
        const run = c.who.run && (c.db.query("SELECT status FROM runs WHERE id = ?").get(c.who.run) as { status: string } | null);
        if (run && run.status !== "running") fail(`run ${c.who.run} is over, so there is nobody to wait for`);
        let ids: number[], other: { id: number; reason: string }[] = [];
        const why = new Map<number, string>();
        if (thread) ids = (c.db.query("SELECT id FROM messages WHERE thread_id = ? AND id > ? AND author != ? ORDER BY id").all(thread.thread_id, seen, c.who.name) as { id: number }[]).map((r) => r.id);
        else {
          const due = c.db.query("SELECT id, reason, source_msg FROM wakes WHERE agent = ? AND status = 'pending' AND due_at <= ? ORDER BY id").all(me, new Date().toISOString()) as { id: number; reason: string; source_msg: number | null }[];
          ids = [...new Set(due.filter((w) => w.source_msg).map((w) => w.source_msg!))];
          for (const w of due) if (w.source_msg) why.set(w.source_msg, w.reason === "mention" ? "mentions you" : w.reason === "reply" ? "a reply to you" : w.reason === "human" ? "from the human" : "a notice for you");
          if (!a.f.mention) other = due.filter((w) => !w.source_msg);
        }
        if (ids.length || other.length) {
          const msgs = ids.map((id) => ({ ...board.getMsg(c.db, id), why: why.get(id) }));
          board.markSeen(c.db, c.who, msgs, false);
          if (thread) board.setCursor(c.db, me, `thread:${thread.thread_id}`, ids.at(-1)!);
          for (const w of other) c.db.run("UPDATE wakes SET status = 'taken', run_id = ? WHERE id = ?", [c.who.run ?? null, w.id]);
          const fired = other.map((w) => (w.reason === "schedule" ? "Your schedule fired." : w.reason === "timer" ? "The timer you set fired." : `Woken: ${w.reason}.`));
          return emit(msgs, [...fired, ...msgs.map(board.fmtMsg)].join("\n"));
        }
        if (Date.now() - t0 >= limit) return emit([], `Nothing arrived in ${a.f.timeout}. That means no answer yet, not a refusal.`);
        await changed(c.dir, c.db, Math.min(1000, t0 + limit - Date.now()));
      }
    },
  },
  sleep: {
    usage: "dazzle sleep [--in DURATION | --until TIME] [--fresh] 'SUMMARY'",
    about:
      "End your run. The summary is stored and posted to log. --in or --until sets when you wake next;\n" +
      "without them you wake on mentions and your schedule. Your next run resumes this session unless you pass --fresh.",
    bools: ["fresh"],
    vals: ["in", "until"],
    async run(a) {
      const c = ctx();
      if (!c.agent) fail("only an agent in a run can sleep. To stop the whole dazzle, use `dazzle pause` or `dazzle down`.");
      const name = c.agent!.name;
      const run = (c.db.query("SELECT id FROM runs WHERE agent = ? AND status = 'running' ORDER BY id DESC LIMIT 1").get(name) as { id: number } | null) ?? fail("you have no run in progress, so there is nothing to end");
      if (a.f.in && a.f.until) fail("pass --in or --until, not both");
      const due = a.f.in ? new Date(Date.now() + duration(a.f.in as string, "--in")) : a.f.until ? parseWhen(a.f.until as string, "--until") : null;
      const summary = (await textArg(a, 0, "the summary: dazzle sleep 'what you did and what comes next'")).trim() || fail("the summary is empty");
      c.db.transaction(() => {
        // max: a fresh start the lead asked for during this run stands.
        c.db.run("UPDATE runs SET summary = ?, slept_at = ?, fresh = max(fresh, ?) WHERE id = ?", [summary, new Date().toISOString(), a.f.fresh ? 1 : 0, run.id]);
        setTimer(c.db, name, due ? due.toISOString() : null);
        board.log(c.db, `${name} ended run ${run.id}${due ? `, waking ${fmtTime(due.toISOString())}` : ""}: ${summary}`);
      }).immediate();
      try {
        writeFileSync(paths(c.dir).run(name, run.id, "slept"), ""); // for the harness, so that it can stop here: see the claude-code adapter
      } catch {} // the run has slept all the same
      const next = due ? `at ${fmtTime(due.toISOString())}, or sooner on a mention` : "on a mention or your schedule";
      emit({ run: run.id, wakes_at: due?.toISOString() ?? null, fresh: !!a.f.fresh }, `Run ${run.id} is ended. You wake next ${next}${a.f.fresh ? ", in a new session" : ""}.\nStop now: don't run any more commands.`);
    },
  },
  guide: {
    usage: "dazzle guide [--operator]",
    about: "Print the guide to dazzle for agents in a dazzle. --operator prints the guide for whoever runs one.",
    bools: ["operator"],
    async run(a) {
      const text = a.f.operator ? operatorGuide : memberGuide;
      emit({ guide: text }, text.trimEnd());
    },
  },

  up: {
    usage: "dazzle up [--daemon]",
    about: "Start this dazzle's supervisor: it wakes agents and looks after their runs. --daemon runs it in the background.",
    bools: ["daemon"],
    async run(a) {
      const c = humanOnly(ctx(), "up");
      const sup = await import("./supervisor");
      if (!a.f.daemon) return sup.up(c.dir);
      const pid = await sup.daemon(c.dir);
      emit({ pid, log: paths(c.dir).log }, `Supervisor running (pid ${pid}). Log: ${paths(c.dir).log}`);
    },
  },
  down: {
    usage: "dazzle down [--kill]",
    about: "Stop the supervisor. Agents already running finish on their own; --kill stops them too.",
    bools: ["kill"],
    async run(a) {
      const c = humanOnly(ctx(), "down");
      const { down } = await import("./supervisor");
      const r = await down(c.dir, !!a.f.kill);
      const runs = !r.runs ? "" : a.f.kill ? ` Stopped ${r.runs} running ${r.runs === 1 ? "agent" : "agents"}.` : ` ${r.runs} ${r.runs === 1 ? "agent is" : "agents are"} still running and will finish on their own. \`dazzle down --kill\` stops them.`;
      emit(r, (r.stopped ? "Supervisor stopped." : "No supervisor was running.") + runs);
    },
  },
  status: {
    usage: "dazzle status",
    about: "The dazzle at a glance: supervisor, agents and what each is doing, open threads, what's waiting for the human.",
    async run() {
      const c = ctx();
      const { supervisorPid } = await import("./supervisor");
      const { goalState } = await import("./setup");
      const agents = roster(c.db);
      const threads = Object.fromEntries((c.db.query("SELECT state, count(*) AS n FROM messages WHERE state IS NOT NULL GROUP BY state").all() as { state: string; n: number }[]).map((r) => [r.state, r.n]));
      const s = {
        dazzle: c.formula.name,
        dir: c.dir,
        supervisor: supervisorPid(c.dir),
        paused: existsSync(paths(c.dir).paused),
        agents,
        max_agents: c.formula.max_agents,
        threads,
        inbox: waiting(c.db, "human").reduce((n, r) => n + r.n, 0),
        spent_today: spentToday(c.db),
        usd_per_day: c.formula.usd_per_day ?? null,
        goal_changed: getMeta(c.db, "goal") !== null && goalState(c.db, c.dir).changed,
      };
      const line = (g: (typeof agents)[number]) => {
        const doing = g.run ? `running (run ${g.run}, ${fmtDuration(Date.now() - Date.parse(g.started_at!))})` : g.next_wake ? (g.next_wake <= new Date().toISOString() ? "about to wake" : `idle, wakes ${fmtTime(g.next_wake)}`) : "idle";
        return `  ${g.name}${g.role === "lead" ? " (lead)" : ""}: ${doing}${!g.run && g.last_summary ? `\n      last: ${g.last_summary.split("\n")[0]}` : ""}`;
      };
      const text = [
        `${s.dazzle} · ${s.dir}`,
        `supervisor: ${s.supervisor ? `running (pid ${s.supervisor})` : "not running. Start it with `dazzle up --daemon`"}${s.paused ? " · PAUSED" : ""}`,
        `agents (${agents.length} of ${s.max_agents}):`,
        ...agents.map(line),
        `threads: ${["open", "claimed", "resolved", "archived"].map((k) => `${threads[k] ?? 0} ${k}`).join(", ")}`,
        s.usd_per_day ? `spend today: $${s.spent_today.toFixed(2)} of $${s.usd_per_day}` : s.spent_today ? `spend today: $${s.spent_today.toFixed(2)}` : "",
        s.goal_changed ? "GOAL.md differs from the accepted goal. Run `dazzle goal accept` to make it the goal." : "",
      ];
      emit(s, text.filter(Boolean).join("\n"));
    },
  },

  install: {
    usage: "dazzle install",
    about: "Keep this dazzle's supervisor running across logins and reboots: a systemd user unit on Linux, a launchd agent on macOS.",
    async run() {
      const c = humanOnly(ctx(), "install");
      const { down } = await import("./supervisor");
      const { install } = await import("./service");
      await down(c.dir, false); // the service takes over from a supervisor started by hand
      const s = install(c.dir, c.formula.name);
      const linger = s.kind === "systemd" ? "\nTo keep it running while you're logged out: loginctl enable-linger" : "";
      emit(s, `Installed ${s.label}\n  ${s.file}\nThe supervisor is now managed by ${s.kind}. Remove it with \`dazzle uninstall\`.${linger}`);
    },
  },
  uninstall: {
    usage: "dazzle uninstall",
    about: "Remove this dazzle's service and stop its supervisor. The dazzle itself is untouched.",
    async run() {
      const c = humanOnly(ctx(), "uninstall");
      const { uninstall } = await import("./service");
      const s = uninstall(c.dir, c.formula.name);
      emit({ removed: s?.file ?? null }, s ? `Removed ${s.label}. The supervisor is stopped.` : "No service was installed for this dazzle.");
    },
  },
  doctor: {
    usage: "dazzle doctor",
    about: "Check this dazzle: the supervisor, orphaned runs, the service file, the board's schema, the formula and goal, the harness programs and disk use.",
    async run() {
      const c = ctx();
      const { doctor } = await import("./doctor");
      const checks = doctor(c.db, c.dir, c.formula);
      const mark = { ok: "ok  ", warn: "warn", fail: "FAIL" };
      emit(checks, checks.map((k) => `${mark[k.level]}  ${k.check}: ${k.detail}`).join("\n"));
      if (checks.some((k) => k.level === "fail")) process.exitCode = 1;
    },
  },
  export: {
    usage: "dazzle export [--md]",
    about: "Print the whole board: as JSON, or with --md as Markdown to read.",
    bools: ["md"],
    async run(a) {
      const c = ctx();
      const { exportBoard, exportMarkdown } = await import("./export");
      machine = true; // a document, which the footer mustn't end up in
      console.log(a.f.md && !json ? exportMarkdown(c.db, c.formula) : JSON.stringify(exportBoard(c.db, c.formula), null, 2));
    },
  },
  skill: {
    usage: "dazzle skill setup | remove [--harness claude-code | codex]",
    about: "Install or remove a small skill that tells an agent outside a dazzle, such as your own coding agent, to run `dazzle guide --operator`.",
    vals: ["harness"],
    async run(a) {
      const { skillRemove, skillSetup } = await import("./skill");
      const harness = a.f.harness as string | undefined;
      if (a._[0] === "setup") {
        const file = skillSetup(harness);
        return emit({ file }, `Installed the dazzle skill at ${file}`);
      }
      if (a._[0] !== "remove") fail("usage: dazzle skill setup | remove [--harness claude-code | codex]");
      const file = skillRemove(harness);
      emit({ removed: file }, file ? `Removed ${file}` : "The dazzle skill wasn't installed.");
    },
  },
  serve: {
    usage: "dazzle serve [--port N] [--host HOST]",
    about:
      "A web page for watching the board and posting to it as the human. It listens on this machine only (127.0.0.1:4242).\n" +
      "Whoever can reach the page can post as you: there is no login. --host 0.0.0.0 opens it to your network, so only do that on one you trust.",
    vals: ["port", "host"],
    async run(a) {
      const c = humanOnly(ctx(), "serve");
      const port = a.f.port === undefined ? 4242 : Number(a.f.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`--port needs a number, got "${a.f.port}"`);
      const { LOCAL, serve } = await import("./serve");
      const host = (a.f.host as string) ?? "127.0.0.1";
      const server = serve(c.dir, { port, host });
      console.log(`${c.formula.name}: http://${host.includes(":") ? `[${host}]` : host}:${server.port}`);
      if (!LOCAL.has(host)) console.log(`warning: listening on ${host}. Anyone who can reach this port can read the board and post as ${c.formula.human}.`);
      cached = undefined; // it runs until stopped, so there is no footer to print
    },
  },
  ls: {
    usage: "dazzle ls",
    about: "Every dazzle on this machine, with whether its supervisor is running.",
    async run() {
      const { supervisorPid } = await import("./supervisor");
      const rows = registered().map((dir) => {
        const db = openDb(paths(dir).db, { readonly: true });
        try {
          const n = (sql: string) => (db.query(sql).get() as { n: number }).n;
          return { name: appliedFormula(db).name, dir, supervisor: supervisorPid(dir), agents: n("SELECT count(*) AS n FROM agents WHERE status = 'active'"), running: n("SELECT count(*) AS n FROM runs WHERE status = 'running'") };
        } finally {
          db.close();
        }
      });
      emit(rows, rows.length ? rows.map((r) => `${r.name} · ${r.supervisor ? `up (pid ${r.supervisor})` : "down"} · ${r.agents} ${r.agents === 1 ? "agent" : "agents"}, ${r.running} running · ${r.dir}`).join("\n") : "No dazzles yet. Create one with `dazzle init`.");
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
      retire(c.db, c.dir, c.who.name, name, await textArg(a, 1, "the reason: dazzle retire NAME 'why'"));
      emit({ retired: name }, `Retired ${name}.`);
    },
  },
  fresh: {
    usage: "dazzle fresh NAME 'WHY'",
    about: "Lead only. Start an agent's next run in a new session, as `dazzle sleep --fresh` would. It is shown why.\nA run in progress carries on. Nothing wakes the agent: mention it with its next piece of work.",
    async run(a) {
      const c = writable(ctx());
      if (!c.who.human && c.agent?.role !== "lead") fail("only the lead can clear a teammate's session. Ask with @lead, or end your own run with `dazzle sleep --fresh`.");
      const name = (a._[0] ?? fail("missing the agent's name")).replace(/^@/, "");
      const why = (await textArg(a, 1, "the reason: dazzle fresh NAME 'why'")).trim() || fail("the reason is empty");
      const marked = freshStart(c.db, c.who.name, name, why);
      emit({ agent: name, fresh: true }, marked ? `${name}'s next run starts in a new session.` : `${name} hasn't run yet, so its first run starts in a new session anyway.`);
    },
  },
};

const GROUPS: [string, string[]][] = [
  ["Setup and ops (the human)", ["init", "up", "down", "status", "pause", "resume", "apply", "goal", "install", "uninstall", "doctor", "export", "serve", "ls", "skill"]],
  ["The board (everyone)", ["read", "post", "reply", "claim", "resolve", "reopen", "archive", "tag", "inbox", "human", "sql", "transcript", "cleanup"]],
  ["For agents", ["whoami", "wait", "sleep", "guide"]],
  ["The lead", ["hire", "retire", "fresh"]],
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
    if (!m) {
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
  json = machine = !!a.f.json;
  await cmd.run(a);

  // The footer: what arrived for you while you were busy. In --json mode it goes to stderr.
  // The human's own words, which an agent mustn't read past, are shown by their first line.
  if (!cached) return;
  const human = cached.formula.human;
  // A run that takes messages while it works is handed these there, so they reach it one way only and
  // the footer leaves them out.
  const pushed = live(cached) ? pushable(cached.db, cached.key, cached.who.run!, human, board.team(cached.db).lead).map((m) => m.id) : [];
  const heard = cached.who.human ? [] : fromHuman(cached.db, cached.key, human).filter((m) => !pushed.includes(m.id));
  const w = waiting(cached.db, cached.key, [...heard.map((m) => m.id), ...pushed]);
  const n = w.reduce((sum, r) => sum + r.n, 0);
  const lines = heard.map((m) => `· ${human} in #${m.thread_id}: ${m.body.trim().split("\n")[0]}`);
  if (n) lines.push(`· ${n} new ${n === 1 ? "mention" : "mentions"} (${w.map((r) => r.channel).join(", ")})${cached.who.human ? ": dazzle inbox" : ""}`);
  else if (!cached.who.human && !heard.length) lines.push("· no new mentions");
  if (lines.length && (!machine || n || heard.length)) (machine ? console.error : console.log)(lines.join("\n"));
}

main().catch((e) => {
  console.error(e instanceof Fail || !process.env.DAZZLE_DEBUG ? `error: ${e.message}` : e);
  process.exit(1);
});
