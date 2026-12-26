// The supervisor: one small loop per dazzle. Each tick it reaps finished runs, fires schedules,
// and starts a run for every idle agent with a reason to wake. Runs are detached processes whose
// output and exit code land in files, so the supervisor can die and come back without losing any.
// It ticks when there is news, and every 2 seconds in case it missed some: see notice.ts.
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { ADAPTERS } from "./adapters";
import { type Agent, dropFifos, getAgent, killGroup, token, workspace } from "./agents";
import { log, notice, team } from "./board";
import { nextFire } from "./cron";
import { closeDb, getMeta, openDb, setMeta } from "./db";
import { fail, paths, selfArgv, shq, writeAtomic } from "./dir";
import { agentConf, appliedFormula, type Formula } from "./formula";
import { changed, nudge } from "./notice";
import { buildPrompt, type Wake } from "./prompt";
import { acceptGoal, goalState } from "./setup";
import { now } from "./time";
import type { Run } from "./transcript";
import { consume, enqueue, type Pushed, pushable, spentToday } from "./wakes";
import { makeWorktree } from "./worktree";

/** The longest time between two ticks. */
const TICK_MS = Number(process.env.DAZZLE_TICK_MS) || 2000;
/** How long a run may keep going after `dazzle sleep` before it is stopped, and how late a live run's shell may be. */
const GRACE_MS = Number(process.env.DAZZLE_GRACE_MS) || 30_000;
/** The pause after a crash: it starts at the first, and doubles with each crash in a row up to the second. */
const PAUSE_MS = 15_000, LONGEST_PAUSE_MS = 15 * 60_000;
/** A usage limit said to lift later than this is not believed. The longest known is a month. */
const FAR_MS = 32 * 24 * 60 * 60_000;

/** How old a teammate's message is before it is pushed: `dazzle wait`, which looks every second, returns it first. */
const WAIT_MS = 1500;

/** How long a standby waits for its agent to wake, and how many may wait at once: the newest. */
const STANDBY_MS = Number(process.env.DAZZLE_STANDBY_MS) || 5 * 60_000, STANDBYS = 3;

/** A message pushed into a running agent's session. The tag at the start is how its echo is recognised. */
const pushedText = (m: Pushed, human: string) => {
  const from = m.author === human ? "the human" : `${m.author}, ${m.mate ? "a teammate" : "the lead"}`;
  const todo = m.mate ? "It needn't stop your work: deal with it when it suits, before you end your run." : "Read it now and act on it: it may change what you are doing.";
  return `[dazzle: message #${m.id}] From ${from}, in ${m.channel}${m.reply_to ? ` (a reply to #${m.reply_to})` : ""}, while you were working:\n\n${m.body}\n\n${todo} It counts as read; there is no need to fetch it again.`;
};

/**
 * The shell for a run that takes messages while it works. The harness reads a FIFO, fed from the
 * input file: the prompt, then each line the supervisor appends. A second `tail` hands the output to
 * `grep`, and the line that shows the turn is over stops both tails, which closes the harness's input
 * so it exits. All of them sleep until there is something to read. Everything is in the run's process
 * group, so the run needs no supervisor to finish.
 * The feeder passes on whole lines only, so stopping its tail never leaves the harness half a message.
 * The tails write to FIFOs of their own so that the shell knows their pids: a tail left alone notices
 * that its reader is gone only when it next has something to write. Each FIFO is removed once both
 * its ends are open, or at the end if the harness died before that: nothing is left behind.
 * If a part of this fails, the supervisor sees to it that the run still ends: see `rescue`.
 */
export const liveShell = (cmd: string, input: string, fifo: string, out: string, exit: string, done: string) =>
  `mkfifo ${fifo} ${fifo}.in ${fifo}.out || { rm -f ${fifo} ${fifo}.in ${fifo}.out; echo 1 > ${exit}; exit; }
: > ${out}
tail -n +1 -f ${input} > ${fifo}.in & tail_in=$!
tail -n +1 -f ${out} > ${fifo}.out & tail_out=$!
(rm -f ${fifo} ${fifo}.in; while IFS= read -r line; do printf '%s\\n' "$line"; done) < ${fifo}.in > ${fifo} & feed=$!
(rm -f ${fifo}.out; grep -Eq ${shq(done)} && kill $tail_in $tail_out) < ${fifo}.out & scan=$!
${cmd} > ${out} 2>&1; code=$?
kill $tail_in $tail_out $feed $scan 2>/dev/null
rm -f ${fifo} ${fifo}.in ${fifo}.out
echo $code > ${exit}`;

/**
 * What the thread that makes the day's snapshot runs. The copy gets its real name only when it is whole
 * and SQLite has put it on disk. Tried on a nearly full disk, it would take the last room from the board
 * each time, so it needs twice what it will use.
 */
const COPY = `
const { workerData: { board, dir, tmp, file } } = require("node:worker_threads");
const { renameSync, statfsSync, statSync } = require("node:fs"), { Database } = require("bun:sqlite");
const disk = statfsSync(dir);
if (disk.bavail * disk.bsize < 2 * statSync(board).size) throw new Error("too little room on the disk");
const db = new Database(board, { readonly: true });
db.run("VACUUM INTO ?", [tmp]);
db.close();
renameSync(tmp, file);`;

/**
 * An agent's next process, started when its last run ended, so that a wake need not wait for the harness to start: the
 * process of a live run whose prompt is not in its input yet. It is no run, and does nothing, until a wake adds that.
 * It is noted on the board, so that the next supervisor can clear it away if this one is killed.
 */
type Standby = { agent: string; id: number; pid: number; at: number; session: string; like: string };

/** The oldest first. */
const standbys = (db: Database) => (db.query("SELECT value FROM meta WHERE key LIKE 'standby:%' ORDER BY value ->> 'at'").all() as { value: string }[]).map((r) => JSON.parse(r.value) as Standby);

/** Throw standbys away: all, or one agent's. */
function drop(db: Database, dir: string, agent?: string): void {
  for (const s of standbys(db)) {
    if (agent && s.agent !== agent) continue;
    db.run("DELETE FROM meta WHERE key = ?", [`standby:${s.agent}`]);
    end(dir, s);
  }
}

/** End what is left of a standby's process, and remove its files if it never got a prompt. Nobody need wait for this, and it kills what won't stop. */
function end(dir: string, s: { agent: string; id: number; pid: number }): void {
  const f = paths(dir).run(s.agent, s.id, ""), ours = shq(f.replace(/[^\w/]/g, "."));
  const stop = `pgrep -g ${s.pid} -f ${ours} > /dev/null && { kill -TERM -${s.pid}; sleep 2; kill -KILL -${s.pid}; }; [ -e ${shq(`${f}prompt`)} ] || rm -f ${shq(f)}*`;
  spawn("/bin/sh", ["-c", stop], { detached: true, stdio: "ignore" }).unref();
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Is a supervisor running for this dazzle? The lock is an exclusive SQLite transaction it holds
 * for life. This probe only tries to read, which that lock refuses, so a probe can never be the
 * reason a supervisor fails to take the lock.
 */
export function lockHeld(dir: string): boolean {
  const p = paths(dir).lock;
  if (!existsSync(p)) return false;
  const lock = new Database(p, { readonly: true });
  try {
    lock.exec("PRAGMA busy_timeout = 0");
    lock.query("SELECT count(*) FROM sqlite_master").get();
    return false;
  } catch {
    return true;
  } finally {
    lock.close();
  }
}

export const supervisorPid = (dir: string): number | null => (lockHeld(dir) && existsSync(paths(dir).pid) ? Number(readFileSync(paths(dir).pid, "utf8")) : null);

/** Schedule wakes due between two moments. A schedule that fired many times while we were down fires once. */
export function fireSchedules(db: Database, f: Formula, from: Date, to: Date): void {
  for (const a of db.query("SELECT * FROM agents WHERE status = 'active'").all() as Agent[]) {
    const due = agentConf(f, a).schedule.some((expr) => nextFire(expr, from) <= to);
    if (due && !db.query("SELECT 1 FROM wakes WHERE agent = ? AND reason = 'schedule' AND status = 'pending'").get(a.name)) enqueue(db, a.name, "schedule");
  }
}

export class Supervisor {
  db: Database;
  f!: Formula;
  private making = false; // git is making a worktree: one at a time, since several at once fight over the disk
  private tried = new Set<string>(); // agents whose worktree git has just made, or could not make
  copy?: Worker; // the thread making the day's snapshot, while it does
  private p: ReturnType<typeof paths>;
  private offsets = new Map<number, number>(); // how far into each run's output we've read
  private heard = new Map<number, string>(); // when the last command of each run, as far as we've read, came back
  private late = new Map<number, number[]>(); // messages each run was shown after it had slept
  private over = new Map<number, number>(); // when we first saw each run end a turn; Infinity once rescued
  private minute = "";
  private lifts = new Map<number, number>(); // when the usage limit that refuses a run lifts
  private early = new Set<string>(); // agents whose last pause was cut short, to end as a limit lifts
  private rested: string[] = []; // agents whose run has just ended well
  private distrust = false; // a standby has failed: no more of them
  private told = new Set<string>(); // why there was no standby, each reason logged once

  constructor(private dir: string) {
    this.p = paths(dir);
    this.db = openDb(this.p.db);
    // It notes each run's session, tokens and spend as they stream in, too often to wait for the disk.
    // A power cut can drop its last few notes; the next command that writes syncs them with its own.
    this.db.exec("PRAGMA synchronous = NORMAL");
  }

  say(line: string): void {
    const text = `${now()} ${line}\n`;
    appendFileSync(this.p.log, text);
    if (process.stdout.isTTY) process.stdout.write(text);
  }

  boot(): void {
    // The goal of record is first set here: nothing has run yet, so GOAL.md is the human's own.
    if (getMeta(this.db, "goal") === null) acceptGoal(this.db, this.dir, appliedFormula(this.db).human);
    // Agents call `dazzle`; make sure that resolves to this same build.
    writeAtomic(join(this.p.bin, "dazzle"), `#!/bin/sh\nexec ${selfArgv().map(shq).join(" ")} "$@"\n`, 0o755);
    // Re-adopt runs from before a restart. A recorded pid that now belongs to something else is not ours.
    // One `ps` tells about all of them, a line for each, since starting one takes far longer than what it does.
    const live = (this.db.query("SELECT * FROM runs WHERE status = 'running' AND pid IS NOT NULL ORDER BY id").all() as Run[]).filter((r) => alive(r.pid!));
    const ps = live.length ? Bun.spawnSync(["ps", "-ww", "-o", "pid=", "-o", "command=", "-p", live.map((r) => r.pid).join(",")]).stdout.toString() : "";
    const lines = new Map(ps.split("\n").map((line) => [parseInt(line), line]));
    for (const r of live) {
      if (lines.get(r.pid!)?.includes(this.p.run(r.agent, r.id, "jsonl"))) this.say(`adopted run ${r.id} (${r.agent}, pid ${r.pid})`);
      else this.db.run("UPDATE runs SET pid = NULL WHERE id = ?", [r.id]);
    }
    drop(this.db, this.dir); // those of a supervisor that was killed
  }

  tick(): void {
    this.f = appliedFormula(this.db);
    this.reap();
    const minute = now().slice(0, 16);
    if (minute !== this.minute) {
      this.minute = minute;
      this.everyMinute();
    }
    this.push();
    if (existsSync(this.p.paused) || this.overBudget()) return drop(this.db, this.dir);
    const due = this.db
      .query(
        `SELECT DISTINCT w.agent FROM wakes w JOIN agents a ON a.name = w.agent AND a.status = 'active'
         WHERE w.status = 'pending' AND w.due_at <= ? AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.agent = w.agent AND r.status = 'running')`,
      )
      .all(now()) as { agent: string }[];
    for (const { agent } of due) if (this.housed(getAgent(this.db, agent)!) && !this.takeOver(getAgent(this.db, agent)!)) this.start(getAgent(this.db, agent)!);
    this.standBy();
  }

  /** False until git has made the agent's worktree. What wakes the agent waits, and the tick after that starts it, there or in the project root. */
  private housed(a: Agent): boolean {
    if (agentConf(this.f, a).workspace !== "worktree" || this.tried.delete(a.name)) return true;
    if (this.making && !existsSync(this.p.workspace(a.name))) return false;
    try {
      const state = makeWorktree(this.dir, a.name, (line) => log(this.db, line), () => {
        this.making = false;
        this.tried.add(a.name);
        nudge(this.dir);
      });
      if (state !== "started") return !state;
      this.making = true;
      this.say(`git is making ${a.name}'s worktree`);
      return false;
    } catch (e) {
      this.say(`${a.name}'s worktree: ${(e as Error).message}`);
      return true;
    }
  }

  /** How long the next tick can wait if nothing happens: less than usual if a timer, a retry or a schedule comes due after `from`. */
  rest(from: string): number {
    const { at } = this.db.query("SELECT min(due_at) AS at FROM wakes WHERE status = 'pending' AND due_at > ?").get(from) as { at: string | null };
    return Math.min(TICK_MS, 60_000 - (Date.now() % 60_000), at ? Date.parse(at) - Date.now() : Infinity);
  }

  /** The optional daily spend cap. At 80% the lead is told; at 100% nothing wakes and the human is told. */
  private overBudget(): boolean {
    const cap = this.f.usd_per_day;
    if (cap === undefined) return false;
    const db = this.db, spent = spentToday(db), today = new Date().toLocaleDateString("sv");
    if (spent >= cap && getMeta(db, "spend_stop") !== today) {
      notice(db, "human", `Today's spend cap is reached: $${spent.toFixed(2)} of $${cap}. Nothing wakes until tomorrow, unless you raise usd_per_day and run \`dazzle apply\`.`, ["human"]);
      setMeta(db, "spend_stop", today);
    } else if (spent >= 0.8 * cap && spent < cap && getMeta(db, "spend_warn") !== today) {
      const lead = team(db).lead;
      log(db, `Spend is at $${spent.toFixed(2)} of today's $${cap} cap. At the cap, nothing wakes until tomorrow.`, lead ? [lead] : []);
      setMeta(db, "spend_warn", today);
    }
    return spent >= cap;
  }

  /** Read new output from a run's file: the session id to resume later, and what it cost. */
  private ingest(r: Run): void {
    const file = this.p.run(r.agent, r.id, "jsonl");
    if (!existsSync(file)) return;
    const from = this.offsets.get(r.id) ?? 0, size = statSync(file).size;
    if (size <= from) return;
    const buf = Buffer.alloc(size - from);
    const fd = openSync(file, "r");
    readSync(fd, buf, 0, buf.length, from);
    closeSync(fd);
    const end = buf.lastIndexOf(10); // only whole lines; the rest is read next time
    if (end < 0) return;
    this.offsets.set(r.id, from + end + 1);
    const parse = (ADAPTERS[r.harness] ?? ADAPTERS.command!).parse;
    let context: number | undefined, slept: string | null | undefined, tokens: number | undefined;
    for (const line of buf.subarray(0, end).toString().split("\n")) {
      const e = parse(line);
      if (!e) continue;
      if (e.context !== undefined) context = e.context;
      // If the model answers after all (on paid extra usage, say), the limit isn't what ends the run.
      if (e.lifts !== undefined) this.lifts.set(r.id, e.lifts);
      else if (e.context) this.lifts.delete(r.id);
      if (e.sessionId) this.db.run("UPDATE runs SET session_id = ? WHERE id = ?", [e.sessionId, r.id]);
      // A pushed message the agent has now been shown counts as read, by this run. Not one it was shown
      // after `dazzle sleep` came back: the agent has said goodbye, so it wakes the next run instead,
      // unless the agent runs another command after all. We may be reading this well after it happened,
      // so the lines' own times decide.
      if (e.shown) {
        if (slept === undefined) slept = (this.db.query("SELECT slept_at FROM runs WHERE id = ?").get(r.id) as Run).slept_at;
        if (!slept || (this.heard.get(r.id) ?? slept) < slept) consume(this.db, r.agent, [e.shown], r.id);
        else this.late.set(r.id, [...(this.late.get(r.id) ?? []), e.shown]);
      }
      if (e.at) {
        this.heard.set(r.id, e.at);
        consume(this.db, r.agent, this.late.get(r.id) ?? [], r.id);
        this.late.delete(r.id);
      }
      if (e.over && !this.over.has(r.id)) this.over.set(r.id, Date.now());
      if (e.usd !== undefined) this.db.run("UPDATE runs SET usd = ? WHERE id = ?", [e.usd, r.id]);
      if (e.tokens !== undefined) tokens = (tokens ?? 0) + e.tokens;
      // A session total, less what this agent's earlier runs in the same session were already charged.
      // A run that never reported one (a crash, say) is counted in the next run's share.
      if (e.sessionUsd !== undefined)
        this.db.run(
          `UPDATE runs SET usd = max(0, ? - (SELECT coalesce(sum(p.usd), 0) FROM runs p WHERE p.agent = runs.agent AND p.session_id = runs.session_id AND p.id < runs.id)) WHERE id = ?`,
          [e.sessionUsd, r.id],
        );
    }
    if (context !== undefined) this.db.run("UPDATE runs SET context = ? WHERE id = ?", [context, r.id]);
    // Each turn's tokens add up. Read from the start of the file (after a restart, say), the count starts over.
    if (tokens !== undefined) this.db.run("UPDATE runs SET tokens = ? + iif(?, 0, coalesce(tokens, 0)) WHERE id = ?", [tokens, from === 0 ? 1 : 0, r.id]);
  }

  /**
   * The session a run resumes: that of the agent's run before it. None if the agent or the lead asked for a
   * fresh one, or if that run never got a session (a failed resume lands here, and so falls back to a fresh start).
   */
  private resumes(agent: string, harness: string, before = Number.MAX_SAFE_INTEGER): string | undefined {
    const last = this.db.query("SELECT session_id, fresh, harness FROM runs WHERE agent = ? AND id < ? ORDER BY id DESC LIMIT 1").get(agent, before) as Pick<Run, "session_id" | "fresh" | "harness"> | null;
    return last && !last.fresh && last.harness === harness ? (last.session_id ?? undefined) : undefined;
  }

  /**
   * Did a crashed run fail to resume its session, for example because the session's file is gone? It then never
   * had one, so the next run starts fresh: this can't happen twice in a row. A harness that was killed or could
   * not be run at all (exit codes from 126) says nothing about the session.
   */
  private lostSession(r: Run): boolean {
    return !!r.exit_code && r.exit_code < 126 && !r.session_id && !!this.resumes(r.agent, r.harness, r.id);
  }

  private reap(): void {
    for (const r of this.db.query("SELECT * FROM runs WHERE status = 'running' ORDER BY id").all() as Run[]) {
      this.ingest(r);
      const exitFile = this.p.run(r.agent, r.id, "exit");
      if (r.pid && existsSync(exitFile) && !statSync(exitFile).size && alive(r.pid)) continue; // about to be written
      if (r.pid && !existsSync(exitFile) && alive(r.pid)) {
        this.rescue(r);
        if (!r.slept_at || Date.now() - Date.parse(r.slept_at) < GRACE_MS) continue;
        killGroup(r.pid); // it said goodbye a while ago and is still here
      }
      dropFifos(this.dir, r.agent, r.id);
      this.ingest(r); // what it wrote between the first read and its exit, such as its cost
      // Empty once the process is gone: the disk was full, so nobody knows how it ended.
      const gone = !r.pid || !alive(r.pid);
      const code = existsSync(exitFile) && (!gone || statSync(exitFile).size) ? Number(readFileSync(exitFile, "utf8")) : null;
      this.offsets.delete(r.id);
      this.over.delete(r.id);
      this.heard.delete(r.id);
      this.late.delete(r.id);
      if (this.takenBack(r, code)) continue;
      // Given no prompt, a harness ends well without a word. What woke the run must not be lost with it.
      const unprompted = this.unprompted(r);
      // A run that said goodbye with `dazzle sleep` ended well however its process exited.
      if (r.slept_at || (code === 0 && !unprompted)) {
        this.db.run("UPDATE runs SET status = 'ok', ended_at = ?, exit_code = ? WHERE id = ? AND status = 'running'", [now(), code, r.id]);
        this.lifts.delete(r.id);
        this.early.delete(r.agent);
        this.say(`run ${r.id} (${r.agent}) ended`);
        this.rested.push(r.agent);
        continue;
      }
      this.db.transaction(() => {
        this.db.run("UPDATE runs SET status = 'crashed', ended_at = ?, exit_code = ? WHERE id = ?", [now(), code, r.id]);
        // Nothing the run was woken for is lost: its wakes go back in the queue, after a growing pause.
        // A lost session is not counted and needs no pause: the fresh start that follows shows whether the agent works.
        const recent = this.db.query("SELECT * FROM runs WHERE agent = ? ORDER BY id DESC LIMIT 16").all(r.agent) as Run[];
        const streak = recent.findIndex((x) => x.status !== "crashed");
        const n = this.lostSession(recent[0]!) ? 0 : recent.slice(0, streak < 0 ? undefined : streak).filter((x) => !this.lostSession(x)).length;
        let pause = n && Math.min(PAUSE_MS * 2 ** (n - 1), LONGEST_PAUSE_MS);
        // Refused by a usage limit, the agent tries again the moment it lifts. Until then it tries at the slowest
        // pace: not faster, as each refused try leaves its prompt in the session, but not never, as a limit can be
        // lifted early. No pause is cut short twice in a row, so a limit that always says "soon" can't make a loop.
        const at = Date.now(), left = (this.lifts.get(r.id) ?? 0) - at, short = left < pause;
        const known = left > 0 && left < FAR_MS && !(short && this.early.has(r.agent));
        if (known) pause = Math.min(left, LONGEST_PAUSE_MS);
        this.early[known && short ? "add" : "delete"](r.agent);
        const retryAt = new Date(at + pause).toISOString();
        this.db.run("UPDATE wakes SET status = 'pending', run_id = NULL, due_at = ? WHERE run_id = ? AND status = 'taken'", [retryAt, r.id]);
        const lead = team(this.db).lead;
        const why = code === null ? "its process was killed" : code === 0 ? "it never got its prompt" : `exit code ${code}`;
        log(this.db, `${r.agent}'s run ${r.id} crashed (${why}). What woke it is queued again. See: dazzle transcript ${r.id}`, n === 1 && lead && lead !== r.agent ? [lead] : []);
      }).immediate();
      this.lifts.delete(r.id);
      this.say(`run ${r.id} (${r.agent}) crashed`);
    }
  }

  /** A live run whose harness has not reported a session, which it does as soon as it reads its prompt. */
  private unprompted(r: Run): boolean {
    return existsSync(this.p.run(r.agent, r.id, "stdin")) && !(this.db.query("SELECT session_id FROM runs WHERE id = ?").get(r.id) as Run).session_id;
  }

  /**
   * The safety net under liveShell, for when a part of it has failed. If the turn was over a while ago,
   * close the harness's input as the shell should have: stop the feeder, which with its sibling is the
   * only child of the run's shell that has the FIFO in its command line. The harness is left to finish
   * what it is doing. An output that stopped in the middle of a line that long ago counts as over too:
   * the disk was full, and the line that ends the turn may never have been written.
   * If the harness has not had its prompt after ten times as long, end the run. A standby, which had started
   * already, doesn't get that long.
   */
  private rescue(r: Run): void {
    const over = this.over.get(r.id) ?? this.cutOff(r) ?? Infinity;
    if (Date.now() - over >= GRACE_MS) {
      this.over.set(r.id, Infinity);
      if (Bun.spawnSync(["pkill", "-P", String(r.pid), "-f", "[.]fifo"]).exitCode === 0) this.say(`run ${r.id} (${r.agent}) was over but still open; closed its input`);
    } else if (Date.now() - Date.parse(r.started_at) >= 10 * GRACE_MS && this.unprompted(r)) killGroup(r.pid!);
    else if (Date.now() - Date.parse(r.started_at) >= GRACE_MS && this.unprompted(r) && this.tookOver(r)) killGroup(r.pid!);
  }

  /** When a live run's output last grew, if it ends in the middle of a line. */
  private cutOff(r: Run): number | undefined {
    if (!existsSync(this.p.run(r.agent, r.id, "stdin"))) return undefined;
    const out = statSync(this.p.run(r.agent, r.id, "jsonl"), { throwIfNoEntry: false });
    return out && out.size > (this.offsets.get(r.id) ?? 0) ? out.mtimeMs : undefined;
  }

  private start(a: Agent): void {
    const conf = agentConf(this.f, a);
    const { id, wakes, sessionId } = this.db
      .transaction(() => {
        // Stay alive by default: resume the last session.
        // Read under the write lock, so a lead's `dazzle fresh` can't land between this and the new run.
        const sessionId = this.resumes(a.name, conf.harness);
        const id = Number(this.db.run("INSERT INTO runs (agent, harness, started_at) VALUES (?, ?, ?)", [a.name, conf.harness, now()]).lastInsertRowid);
        this.db.run("UPDATE wakes SET status = 'taken', run_id = ? WHERE agent = ? AND status = 'pending' AND due_at <= ?", [id, a.name, now()]);
        return { id, sessionId, wakes: this.db.query("SELECT id, reason, source_msg FROM wakes WHERE run_id = ?").all(id) as Wake[] };
      })
      .immediate();

    try {
      const cwd = workspace(this.dir, a.name, conf.workspace, true);
      const prompt = buildPrompt(this.db, this.dir, this.f, a, { runId: id, resumed: !!sessionId, cwd, wakes });
      writeAtomic(this.p.run(a.name, id, "prompt"), prompt);
      this.db.run("UPDATE runs SET pid = ? WHERE id = ?", [this.launch(a, id, sessionId, ADAPTERS[conf.harness]!.push?.line(prompt)) ?? null, id]);
      this.say(`run ${id} (${a.name}) started${sessionId ? ", resuming its session" : ""}: ${wakes.map((w) => w.reason).join(", ")}`);
    } catch (e) {
      // Leave the row running with no pid: the next tick reaps it as a crash and requeues its wakes.
      this.say(`run ${id} (${a.name}) failed to start: ${(e as Error).message}`);
      writeAtomic(this.p.run(a.name, id, "jsonl"), `dazzle could not start this run: ${(e as Error).message}\n`);
    }
  }

  /** What a run's process is: its shell, folder and environment. `live` if it takes its prompt, and more, from its input file. */
  private recipe(a: Agent, id: number, sessionId?: string) {
    const conf = agentConf(this.f, a);
    const adapter = ADAPTERS[conf.harness]!;
    const file = (ext: string) => this.p.run(a.name, id, ext);
    // Unset means on only where it has been tried: nobody has run a live run's shell on macOS yet.
    const live = (conf.push_messages ?? process.platform === "linux") && adapter.push ? file("fifo") : undefined;
    const cmd = adapter.command({ promptFile: file("prompt"), sessionId, model: conf.model, effort: conf.effort, permissionMode: conf.permission_mode, command: conf.command, live, slept: file("slept") });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !adapter.strip?.test(k)) env[k] = v;
    Object.assign(env, adapter.env, {
      DAZZLE_DIR: this.dir,
      DAZZLE_AGENT: a.name,
      DAZZLE_TOKEN: token(this.dir, a.name),
      DAZZLE_RUN: String(id),
      PATH: `${this.p.bin}:${process.env.PATH ?? ""}`,
    });
    const out = shq(file("jsonl")), exit = shq(file("exit"));
    const sh = live ? liveShell(cmd, shq(file("stdin")), shq(live), out, exit, adapter.push!.done) : `${cmd} > ${out} 2>&1; echo $? > ${exit}`;
    return { live, env, cwd: workspace(this.dir, a.name, conf.workspace, true), sh: `${sh}\necho > ${shq(this.p.nudge)}` };
  }

  /** Start a run's process and return its pid. For a live run, `input` is the first line it reads. */
  private launch(a: Agent, id: number, sessionId?: string, input?: string, before = ""): number | undefined {
    const { live, env, cwd, sh } = this.recipe(a, id, sessionId);
    if (live) writeAtomic(this.p.run(a.name, id, "stdin"), input + "\n");
    // Detached, in its own process group, with the exit code written to a file: the run
    // outlives this supervisor, and whichever supervisor is around later can tell how it ended.
    const child = spawn("/bin/sh", ["-c", before + sh], { cwd, env, detached: true, stdio: "ignore" });
    child.on("error", (e) => this.say(`run ${id} (${a.name}) failed to start: ${e.message}`));
    child.unref();
    return child.pid;
  }

  // ---- Standbys. A run that takes none over goes through `start` and `reap` as if there were none.

  /** Throw away the standbys that have had their time, and start the next process of the agents whose run has just ended well. */
  private standBy(): void {
    // On macOS `freemem` leaves out what the system could free, so there this is stricter than it looks.
    const roomy = freemem() > totalmem() / 4;
    for (const s of standbys(this.db)) {
      const dead = !alive(s.pid), old = Date.now() - s.at > STANDBY_MS;
      if (dead && !old) this.noMore(`${s.agent}'s ended while it waited`);
      if (dead || old || this.distrust || !roomy || getAgent(this.db, s.agent)?.status !== "active") drop(this.db, this.dir, s.agent);
    }
    for (const name of this.rested.splice(0)) {
      const a = getAgent(this.db, name)!, session = this.resumes(name, agentConf(this.f, a).harness);
      if (this.distrust || !roomy || !session || a.status !== "active" || this.db.query("SELECT 1 FROM runs WHERE agent = ? AND status = 'running'").get(name)) continue;
      try {
        const at = Date.now(), like = this.like(a, session), waiting = standbys(this.db);
        if (!like) continue;
        if (waiting.length >= STANDBYS) drop(this.db, this.dir, waiting[0]!.agent);
        // Setting the run's number aside keeps every other run off it. If the standby is never used, it is skipped.
        const { seq: id } = this.db.query("UPDATE sqlite_sequence SET seq = seq + 1 WHERE name = 'runs' RETURNING seq").get() as { seq: number };
        // Should no supervisor be left to throw it away, it goes by itself.
        const last = `(trap 'kill $n' TERM; sleep ${STANDBY_MS / 1000 + 30} & n=$!; wait $n && [ ! -e ${shq(this.p.run(name, id, "prompt"))} ] && kill 0) & nap=$!\ntrap 'kill $nap' EXIT\n`;
        const pid = this.launch(a, id, session, ADAPTERS[agentConf(this.f, a).harness]!.ahead!.ask, last);
        if (pid) setMeta(this.db, `standby:${name}`, JSON.stringify({ agent: name, id, pid, at, session, like } satisfies Standby));
      } catch (e) {
        // Something it depends on can't be read, or rules it out: the next run starts as ever.
        const why = (e as Error).message;
        if (!this.told.has(why)) this.say(`no standbys: ${why}`);
        this.told.add(why);
      }
    }
  }

  /** A standby failed, so what is taken for granted about the harness may no longer hold. Every run starts a new process until the next supervisor. */
  private noMore(why: string): void {
    if (!this.distrust) this.say(`no more standbys until the supervisor restarts: ${why}`);
    this.distrust = true;
  }

  /** A fingerprint of all that decides what an agent's next process would be, but its run's number. Undefined if it may not be started ahead. */
  private like(a: Agent, session: string): string | undefined {
    const { live, env, cwd, sh } = this.recipe(a, 0, session), ahead = ADAPTERS[agentConf(this.f, a).harness]!.ahead;
    return live && ahead && String(Bun.hash(JSON.stringify([env, cwd, sh, new Date().toDateString(), ahead.reads(cwd, session, env)])));
  }

  /** Is a standby just what a new process would be, and does it answer? In any doubt, no. */
  private ready(a: Agent, s: Standby): boolean {
    const ahead = ADAPTERS[agentConf(this.f, a).harness]!.ahead!, file = (ext: string) => this.p.run(a.name, s.id, ext);
    const answers = () => readFileSync(file("jsonl"), "utf8").split(ahead.answer).length;
    try {
      if (this.distrust || !alive(s.pid) || s.like !== this.like(a, s.session)) return false;
      const n = answers();
      // Still starting, it is a new process with a lead, unless it takes suspiciously long.
      if (n === 1) return Date.now() - s.at < 10_000;
      appendFileSync(file("stdin"), `${ahead.ask}\n`); // it may hang by now, and must not hold the wake up
      for (const end = Date.now() + 200; Date.now() < end; Bun.sleepSync(2)) if (answers() > n) return true;
    } catch {}
    return false;
  }

  /** Give what wakes an agent to its standby. False if it has none that can be used: then `start` does it all. */
  private takeOver(a: Agent): boolean {
    const s = standbys(this.db).find((x) => x.agent === a.name), conf = agentConf(this.f, a);
    if (!s) return false;
    const wakes = this.ready(a, s) && this.db
      .transaction(() => {
        if (this.resumes(a.name, conf.harness) !== s.session) return false; // a lead's `dazzle fresh` has just landed
        this.db.run("INSERT INTO runs (id, agent, harness, started_at) VALUES (?, ?, ?, ?)", [s.id, a.name, conf.harness, now()]);
        this.db.run("UPDATE wakes SET status = 'taken', run_id = ? WHERE agent = ? AND status = 'pending' AND due_at <= ?", [s.id, a.name, now()]);
        return this.db.query("SELECT id, reason, source_msg FROM wakes WHERE run_id = ?").all(s.id) as Wake[];
      })
      .immediate();
    if (!wakes) {
      drop(this.db, this.dir, a.name);
      return false;
    }
    try {
      const prompt = buildPrompt(this.db, this.dir, this.f, a, { runId: s.id, resumed: true, cwd: workspace(this.dir, a.name, conf.workspace, true), wakes });
      writeAtomic(this.p.run(a.name, s.id, "prompt"), prompt);
      appendFileSync(this.p.run(a.name, s.id, "stdin"), ADAPTERS[conf.harness]!.push!.line(prompt) + "\n");
      this.db
        .transaction(() => {
          this.db.run("UPDATE runs SET pid = ? WHERE id = ?", [s.pid, s.id]);
          this.db.run("DELETE FROM meta WHERE key = ?", [`standby:${a.name}`]);
        })
        .immediate();
      this.say(`run ${s.id} (${a.name}) started on standby, resuming its session: ${wakes.map((w) => w.reason).join(", ")}`);
    } catch (e) {
      this.say(`run ${s.id} (${a.name}) failed to start: ${(e as Error).message}`); // with no pid, the next tick takes it back
    }
    return true;
  }

  /** Did this run take over a standby? The question it was asked then comes first in its input. */
  private tookOver(r: Run): boolean {
    const ahead = ADAPTERS[r.harness]?.ahead, input = this.p.run(r.agent, r.id, "stdin");
    return !!ahead && existsSync(input) && readFileSync(input, "utf8").startsWith(ahead.ask);
  }

  /**
   * A run on standby that is over before the model has said anything is taken back, as if it had never been: what
   * woke the agent goes to a new process, in the same session. Every other run is `reap`'s, also one that failed later.
   */
  private takenBack(r: Run, code: number | null): boolean {
    const { context, fresh } = this.db.query("SELECT context, fresh FROM runs WHERE id = ?").get(r.id) as Run;
    // A usage limit is no fault of the standby.
    if (r.slept_at || (code === 0 && context) || this.lifts.has(r.id) || !this.tookOver(r)) return false;
    const how = `run ${r.id} (${r.agent}), on standby, ended with ${code === null ? "its process killed" : `exit code ${code}`}`;
    if (r.pid) this.noMore(how);
    if (context || fresh) return false;
    // Killed, it may have left something behind, which must be gone before the next try.
    if (code === null && r.pid) end(this.dir, { agent: r.agent, id: r.id, pid: r.pid });
    if (!r.pid) drop(this.db, this.dir, r.agent);
    this.db
      .transaction(() => {
        this.db.run("UPDATE wakes SET status = 'pending', run_id = NULL, due_at = ? WHERE run_id = ?", [new Date(Date.now() + (code === null ? PAUSE_MS : 0)).toISOString(), r.id]);
        this.db.run("DELETE FROM runs WHERE id = ?", [r.id]);
      })
      .immediate();
    this.say(`${how} before the model said anything: taken back`);
    return true;
  }

  /**
   * Hand what others write to an agent to its run, if the run takes messages while it works. A wake is
   * marked as pushed (its run_id set, still pending) before its line is written, so a message is never
   * pushed twice. It stays pending until the agent is shown it (see ingest); if the run ends first, the
   * next run is woken for it as if it had never been pushed.
   */
  private push(): void {
    const t = team(this.db);
    for (const r of this.db.query("SELECT * FROM runs WHERE status = 'running' AND slept_at IS NULL ORDER BY id").all() as Run[]) {
      const input = this.p.run(r.agent, r.id, "stdin"), adapter = ADAPTERS[r.harness];
      if (!adapter?.push || !existsSync(input)) continue;
      for (const m of pushable(this.db, r.agent, r.id, t.human, t.lead)) {
        if (m.mate && Date.now() - Date.parse(m.due_at) < WAIT_MS) continue;
        if (!this.db.run("UPDATE wakes SET run_id = ? WHERE id = ? AND status = 'pending' AND run_id IS NULL", [r.id, m.wake]).changes) continue;
        appendFileSync(input, adapter.push.line(pushedText(m, t.human)) + "\n");
        this.say(`pushed #${m.id} to run ${r.id} (${r.agent})`);
      }
    }
  }

  private everyMinute(): void {
    const db = this.db, f = this.f, today = new Date().toLocaleDateString("sv");

    const last = getMeta(db, "cron_at");
    if (last) fireSchedules(db, f, new Date(last), new Date());
    setMeta(db, "cron_at", now());

    // An edited GOAL.md changes nothing until the human accepts it. Tell them once per edit.
    const g = goalState(db, this.dir);
    if (g.changed && getMeta(db, "goal_noticed") !== g.file) {
      notice(db, "human", "GOAL.md has changed. The team keeps working toward the goal you last accepted until you run `dazzle goal accept`.", ["human"]);
      setMeta(db, "goal_noticed", g.file);
    }

    // One snapshot a day, the last seven kept.
    const backup = join(this.p.backups, `board-${today}.db`);
    if (!this.copy && !existsSync(backup)) this.snapshot(backup);
  }

  /**
   * Copy the board in a thread of its own: a big one takes many seconds, and nothing would wake meanwhile.
   * The thread ends with this process, however that ends, so there is never a second copy at work. What a
   * copy cut short leaves behind doesn't have a snapshot's name, and is removed before the next one.
   */
  private snapshot(file: string): void {
    const dir = this.p.backups;
    const remove = (names: string[]) => names.forEach((n) => rmSync(join(dir, n)));
    const clear = () => remove(readdirSync(dir).filter((n) => /^board-.*\.tmp/.test(n))); // SQLite's journal for it too
    mkdirSync(dir, { recursive: true });
    clear();
    let error: Error | undefined;
    this.copy = new Worker(COPY, { eval: true, workerData: { board: this.p.db, dir, tmp: `${file}.${process.pid}.tmp`, file } });
    this.copy.unref(); // `down` doesn't wait for it
    this.copy.on("error", (e: Error) => (error = e));
    this.copy.on("exit", () => {
      this.copy = undefined;
      try {
        clear();
        if (error) this.say(`the day's snapshot failed, trying again in a minute: ${error.message}`);
        else remove(readdirSync(dir).filter((n) => /^board-.*\.db$/.test(n)).sort().slice(0, -7));
      } catch {} // on a full disk even the log can't be written; the next try tidies and says it again
    });
  }
}

/** Run the supervisor in the foreground until it is told to stop. */
export async function up(dir: string): Promise<void> {
  const p = paths(dir);
  mkdirSync(p.supervisor, { recursive: true });
  const lock = new Database(p.lock);
  try {
    // A short wait rides out another process probing the lock at this instant.
    lock.exec("PRAGMA busy_timeout = 1000; BEGIN EXCLUSIVE");
  } catch {
    fail(`a supervisor is already running for this dazzle${existsSync(p.pid) ? ` (pid ${readFileSync(p.pid, "utf8")})` : ""}`);
  }
  let stop = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => {
    stop = true;
    nudge(dir); // so that it stops now
  });
  writeAtomic(p.pid, String(process.pid)); // after the handlers, so whoever reads it can stop us cleanly
  const s = new Supervisor(dir);
  s.boot();
  s.say(`supervisor up (pid ${process.pid})`);
  while (!stop) {
    let rest = TICK_MS;
    try {
      const from = now();
      s.tick();
      rest = s.rest(from);
    } catch (e) {
      s.say(`tick failed: ${(e as Error).message}`);
    }
    await changed(dir, s.db, rest);
  }
  drop(s.db, dir);
  s.say("supervisor down");
  rmSync(p.pid, { force: true });
  // A copy goes on until this process is gone. The lock is held as long, so the next supervisor can't start a second one beside it.
  if (s.copy) process.on("exit", () => void lock);
  else lock.close();
}

/** Start the supervisor in the background and return once it holds the lock. */
export async function daemon(dir: string): Promise<number> {
  if (lockHeld(dir)) fail(`a supervisor is already running for this dazzle (pid ${supervisorPid(dir)})`);
  mkdirSync(paths(dir).supervisor, { recursive: true });
  const out = openSync(paths(dir).log, "a"); // anything it prints, such as a startup error, lands in the log
  const child = spawn(selfArgv()[0]!, [...selfArgv().slice(1), "up"], { env: { ...process.env, DAZZLE_DIR: dir }, detached: true, stdio: ["ignore", out, out] });
  child.unref();
  closeSync(out);
  for (let i = 0; i < 100 && !lockHeld(dir); i++) await new Promise((r) => setTimeout(r, 50));
  return lockHeld(dir) ? child.pid! : fail(`the supervisor didn't start. See ${paths(dir).log}`);
}

/** Stop the supervisor. Runs keep going unless `kill` is set. */
export async function down(dir: string, kill: boolean): Promise<{ stopped: boolean; runs: number }> {
  // A supervisor writes its pid just after taking the lock, so keep reading it until one is signalled.
  let pid: number | null = null;
  for (let i = 0; i < 200 && lockHeld(dir); i++) {
    const seen = supervisorPid(dir);
    if (seen && seen !== pid) {
      try {
        process.kill((pid = seen), "SIGTERM");
      } catch {} // a pid left by a supervisor that was killed: the new one writes its own
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (lockHeld(dir)) fail(`the supervisor (pid ${pid}) didn't stop`);
  const db = openDb(paths(dir).db);
  drop(db, dir); // left by a supervisor that was killed
  const runs = db.query("SELECT id, agent, pid FROM runs WHERE status = 'running'").all() as { id: number; agent: string; pid: number | null }[];
  if (kill) {
    for (const r of runs) {
      if (r.pid) killGroup(r.pid);
      dropFifos(dir, r.agent, r.id);
    }
    db.run("UPDATE runs SET status = 'killed', ended_at = ? WHERE status = 'running'", [now()]);
    // What those runs were woken for goes back in the queue for the next `dazzle up`.
    db.run(`UPDATE wakes SET status = 'pending', run_id = NULL WHERE status = 'taken' AND run_id IN (${runs.map((r) => r.id).join(",") || "NULL"})`);
  }
  closeDb(db);
  return { stopped: !!pid, runs: runs.length };
}
