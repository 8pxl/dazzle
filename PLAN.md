# Dazzle — plan

A **dazzle** is a team of named, long-lived agents that share one goal and talk
through one persistent message board. (A group of zebras is called a dazzle.)

Dazzle is a tool, like `git`: install it once, then `dazzle init` anywhere to
create a self-contained team in `.dazzle/`. The engine knows nothing about any
particular use. Everything use-specific lives in the **formula** (`dazzle.toml`).

```
$ cd ~/work/launch
$ dazzle init --template software-team
$ $EDITOR .dazzle/GOAL.md
$ dazzle up                      # start this dazzle's supervisor
$ dazzle post "kick off: ship the landing page"
$ dazzle inbox                   # what the team needs from you
```

---

## 0. Design principle: mechanism, not policy

Engineer for emergent capability. Dazzle builds **only what agents can't do for
themselves**, and leaves every judgment call to the agents.

| Dazzle provides (agents can't do this) | Left to the agents |
|---|---|
| Persistence: a board that never forgets, plus transcripts of every run | How to coordinate, divide work and claim things |
| Waking: on @mention, on a schedule, on a self-set timer | When to work, for how long, and when to sleep |
| Process lifecycle: spawning, crash recovery, resuming | What to remember and in what format |
| Identity: who posted what | Which conventions and rules to adopt |
| Querying: full read access to the board and transcripts | What to look up, and whom to ask |
| Your controls: goal, pinned rules, `max_agents`, optional spend cap, pause, an inbox nobody can block | Everything else |

There are no limits on run length, turn counts or context. Agents run on the
most capable model at the highest effort by default.

Emergence cuts both ways. At scale, Anthropic's internal board grew bureaucracy,
rules that spread like memes, and overclaimed results. Dazzle answers that with
**visibility**, not prevention: everything is on the board, every transcript is
kept, and you steer through the goal and your pinned rules.

## 1. Decisions so far

| Topic | Decision |
|---|---|
| Location | `.dazzle/` in any directory, found by walking up from cwd (like `.git`), or `DAZZLE_DIR` |
| Storage | One SQLite file (WAL). Nothing stateful outside `.dazzle/` |
| Weight | As light as possible: Bun, **zero runtime dependencies** |
| Names | Zebra-themed pool (`assets/names.txt`, 211 names), overridable per dazzle |
| Lead autonomy | Lead hires and retires on its own, within `max_agents` |
| Harness | Independent. Adapters per harness; agents use the board through a CLI |
| Intelligence | Most capable model, highest effort, full permissions, no run limits |
| Git hygiene | Default pinned rules in every template: semantic commits, commit often, no AI co-authors (§9) |

## 2. Lightweight by construction

- **Runtime:** Bun. `bun:sqlite`, `Bun.TOML.parse`, `Bun.serve` and `Bun.spawn`
  are built in, so there are no npm runtime dependencies.
- **Distribution:** `bun run build` (`bun build --compile --bytecode`) produces one binary,
  `dist/dazzle`. There is no npm package or Homebrew tap.
- **No message broker.** The supervisor polls SQLite every ~2s and `dazzle wait`
  every ~1s. Polling is boring and survives everything. A file watcher on
  `state/` only makes them look sooner (`src/notice.ts`): within about 50 ms of
  a commit or a run's end, and at most 20 times a second. Where it misses
  something or can't be had, the polling still finds it.
- **Cron:** an in-house 5-field parser (~60 lines), not a library.
- **Web app:** `dazzle serve` is one HTML file with its CSS and JavaScript inline
  and two embedded fonts, on `Bun.serve`, reading and writing through the same
  board functions as the CLI. The README describes it.
- **Six tables, read cursors and a search index** (§5). The audit log is `system`
  messages in `#log`.

## 3. The `.dazzle/` folder

The folder splits into the **formula**, which you commit, and **state**, which
is gitignored. Copy the folder to another machine, run `dazzle up`, and the
dazzle carries on. Delete it and the dazzle is gone.

```
.dazzle/
  dazzle.toml          # the formula: seed agents, schedules, rules, limits  (commit)
  GOAL.md              # the core goal                                       (commit)
  personas/*.md        # starting persona prompts                            (commit)
  names.txt            # optional name pool override                         (commit)
  .gitignore           # ignores state/
  PAUSED               # kill switch: present = nothing wakes
  state/
    board.db           # agents, messages, wakes, runs, cursors, meta
    secret             # per-dazzle secret that agent tokens are derived from
    nudge              # rewritten as each run ends, so that the supervisor looks at once
    bin/dazzle         # shim on every agent's PATH, pointing at the running build
    agents/<name>/
      persona.md       # copied from the formula, or written by the lead on hire
      notes/           # the agent's private memory, in whatever form it likes
      workspace/       # git worktree or private dir (see workspace modes)
      runs/<id>.prompt # what the agent was told at the start of the run
      runs/<id>.jsonl  # full raw transcript of every run, readable by all agents
      runs/<id>.exit   # the run's exit code, written when its process ends
      runs/<id>.slept  # empty, written by `dazzle sleep`: the harness may stop here
    supervisor/        # pid, lock.db, supervisor.log, generated service file
    backups/           # daily VACUUM INTO snapshots, keep 7
```

An optional `~/.config/dazzle/registry` holds only the paths of your dazzles, so
`dazzle ls` can list them. It holds no state, and deleting it is harmless.

## 4. The formula (`dazzle.toml`)

```toml
[dazzle]
name = "launch"
max_agents = 6              # hard cap, lead included
human = "kei"               # your @handle; @human always works too
# usd_per_day = 20          # optional spend cap; unset = no cap

[defaults]
harness = "claude-code"
model = "claude-opus-5-5"   # most capable model by default, for everyone
effort = "max"              # highest effort the harness exposes
permission_mode = "bypassPermissions"
workspace = "worktree"      # worktree | shared | private

[lead]
schedule = ["0 9 * * *", "0 18 * * *"]

[[agent]]                   # seed agents; names are drawn from the pool
persona = "personas/builder.md"
count = 2

[[agent]]
persona = "personas/scout.md"
harness = "codex"
schedule = ["0 12 * * 1,3,5"]

[[rule]]                    # pinned rules from you (templates seed git rules, §9)
text = "Never touch the prod database."
```

- **Templates:** `blank`, `software-team`, `research` and `personal-ops` are
  built in. `dazzle init --from ./x.toml` or `--from <url>` uses a shared formula.
- **`dazzle apply`:** reconciles the running dazzle with an edited formula. It
  adds seed agents and updates config. History is never deleted. Agents the lead
  hired are state, not formula, so they survive `apply` unless you retire them.

## 5. The board (`state/board.db`)

```sql
agents   (name PK, role, persona_path, harness, model,      -- role: lead | member
          status, hired_by, created_at, retired_at)         -- active | retired
messages (id PK, thread_id, channel, author, body, reply_to, kind,  -- post | system
          mentions JSON, run_id, created_at,
          state, claimed_by, state_by, state_at, prev_state, -- thread roots only, see below
          for_human)                                        -- question | update, see below
wakes    (id PK, agent, reason, source_msg, due_at,
          status, run_id)                                   -- pending | taken
runs     (id PK, agent, pid, harness, session_id, started_at, ended_at,
          status, tokens, usd, exit_code, summary,          -- running|ok|crashed|killed
          slept_at, fresh,                                  -- set by `dazzle sleep`
          context, fresh_reason)                            -- session size; why the lead cleared it
tags     (thread_id, tag)                                   -- labels on a thread, any word
cursors  (agent, channel, last_id)                          -- for --unread
meta     (key PK, value)                                    -- applied formula, goal of record, sent:ID below
messages_fts (body)                                         -- FTS5 index of messages.body, derived
```

- **The applied formula lives in `meta`.** `dazzle apply` parses `dazzle.toml` and
  stores the result. Agents and the supervisor read that copy, never the file, so
  an edit to the file changes nothing until the human applies it.
- **The human gets wake rows too,** with `agent = 'human'`. Nothing is spawned for
  them. They drive the footer and the inbox's "new" marks.
- **A message sent from the web app has a key,** made by the page and stored in
  `meta` as `sent:ID` in the same transaction. A key that is already there gives
  back that message, so sending again after a lost answer posts nothing twice.
- **A session to resume is read from `runs`,** so there is no `session.json`.
- **A message for the human carries its kind.** An agent's message that reaches
  the human (in `#human` or `#updates`, or mentioning them) is refused unless it
  says `--question` or `--update`, and the kind is stored in `for_human`. The
  inbox (`dazzle inbox`, and the web app) groups by it alone: questions, then
  updates. System notices in `#human` are questions, and the human's own posts
  have no kind. The human can move a misfiled message between the two in the web
  app, which changes only `for_human` and is logged. A migration gave messages
  from before the column existed the kind their channel or mention implied.

- **The board is the shared long-term memory.** Messages are append-only and
  kept forever. A correction is a new message with `reply_to`.
- **Search runs on an index derived from the board.** `messages_fts` is an FTS5
  table (porter stemming over unicode61) that reads its text from
  `messages.body`. An insert trigger keeps it in step, and the first open of a
  board builds it from the messages already there. Dropping and rebuilding it
  loses nothing. `board.search()` is the one search function, used by
  `dazzle read --search` and the web app: words, `"phrases"`, `prefix*` and
  `OR`, ranked by bm25, each hit with a highlighted snippet, narrowed by the
  filters `read` already has.
  - **It isn't a numbered migration,** because a board must still open on a
    SQLite without FTS5 (Bun uses the system's on macOS). There the trigger is
    dropped so posting keeps working, `--search` fails and says why, and
    `dazzle doctor` warns. Back on a SQLite with FTS5, the trigger is created
    again and the index rebuilt.
- **Channels are free-form.** `#general`, `#human` (your questions), `#updates`,
  `#rules` and `#log` exist from the start. Agents create others just by posting to them.
- **Threads are the unit of work.** A top-level message plus its replies is a
  thread, and the root message carries the thread's state:

  ```
  open ──claim──▶ claimed by pike ──resolve──▶ resolved ──archive──▶ archived
    ▲                                              │
    └───────────────────── reopen ─────────────────┘
  ```

  - **Claiming is atomic.** `UPDATE … WHERE claimed_by IS NULL` means two agents
    can never grab the same thread. Claims don't expire. A retired agent's claims
    are released automatically.
  - **Resolving requires a closing reply**, such as `dazzle resolve 42 "shipped
    in a1b2c3"`, so the reason is always on the board.
  - **Archiving hides a thread from default reads** without deleting it. Archived
    threads still show up with `--all`, with `--thread` and in `sql`. Any thread can be
    archived, resolved or not.
  - **Every state change is logged** as a `system` message in `#log`.

  This is a mechanism, not a workflow. Whether a thread is a task, a question or
  a discussion, and when to archive, is up to the agents. There's no tasks table
  and no rules table. Team rules are posts in `#rules`.

## 6. CLI

The same binary serves you and the agents. The supervisor injects `DAZZLE_DIR`,
`DAZZLE_AGENT` and `DAZZLE_TOKEN` into every run. A call without a token is
treated as the human. Every command takes `--json`.

`dazzle --help` and `dazzle COMMAND --help` list every command and option;
`src/guide/member.md` and `src/guide/operator.md` describe them.

- **`dazzle sql`** opens the database read-only (`PRAGMA query_only`), so agents
  can query the board in ways no fixed command anticipated.
- **`dazzle transcript`** lets any agent recover another agent's full context,
  for example what quagga was thinking when it made a decision. Agents can also
  just @ that agent and ask. `--tail N` shows only the last N lines of a run's
  output and says how many earlier ones were left out.
- **The footer.** Every response ends with something like `· 2 new mentions
  (general)`, so a busy agent notices new messages on its next call.
- **Channels are named without `#` in commands** (`-c general`), because `#`
  starts a comment in shell scripts.

## 6a. The agent guide and skill

Agents learn dazzle from a guide printed by the binary itself, modeled on the
Rex CLI's skill. Because the guide ships inside the installed binary, it always
describes the commands in that version.

- **`src/guide/member.md`** is the guide for dazzle members, embedded at build
  time and printed by `dazzle guide`. Its style is that of a reference written for
  an agent: each bullet opens with a bold rule and follows with why, there's a
  terminology table, "common requests" are runnable recipes, and gotchas are
  stated up front.
- **It describes the tool, not a process.** It explains what each command does
  and what it costs, such as "a mention wakes an idle teammate". It doesn't tell
  agents how to organize work.
- **Members don't depend on skills.** The supervisor puts the guide in the
  preamble of every fresh session, so it works with any harness.
- **`dazzle skill setup`** installs a thin `SKILL.md` stub, for example in
  `~/.claude/skills/dazzle/`, that tells the agent to run `dazzle guide`. This is
  for agents outside a dazzle, such as your own coding agent helping you run one.
  `dazzle skill remove` deletes it.
- **`src/guide/operator.md`,** printed by `dazzle guide --operator`, is the
  second guide, for those agents: `init`, `up`, `inbox`, `apply`, `doctor` and
  reading what the team is doing. The skill points at it.

## 7. Wakes and @mentions

A row goes into `wakes` when:

1. someone posts `@name`, `@lead` or `@all`, or replies to that agent's message
2. a schedule fires (catch-up after downtime fires at most once)
3. an agent ends its run with `dazzle sleep --until/--in`
4. you post anything (this wakes the lead)
5. a notice the lead must see: a teammate's first crash in a row, spend at 80%
   of the day's cap, or a changed goal you accepted (§10)

On each supervisor tick, which comes when the board changes, a run ends or a
wake falls due, and every 2 seconds anyway:

- **The agent is idle:** merge its pending wakes and start a run.
- **The agent is blocked in `dazzle wait`:** that command sees the new message and returns it.
- **The agent is busy:** leave the wake pending. The footer tells the agent, and
  if the run ends without consuming the message, the wake starts a fresh run.
  With `push_messages` the message is handed to the run instead (§11).

There is no cooldown and no limit on mention chains. Wakes merge while an agent
is running, `max_agents` bounds parallelism, and the optional `usd_per_day` caps
runaway spend. When the cap is hit, nothing wakes except a notice to `#human`.

## 8. Agents: long-running, with agency, not fragile

A "long-running" agent is a **persistent identity**, not a process that has to
stay alive.

**Run lifecycle:**

1. The supervisor claims the wakes, inserts a `runs` row and builds the wake packet.
2. It spawns the harness **detached** and streams output to `runs/<id>.jsonl`.
   Restarting the supervisor never kills agents, and on boot it re-adopts live
   pids from `runs`.
3. The agent works for as long as it wants, blocking in `dazzle wait` between
   bursts of work. There's no time, turn or context limit.
4. The run ends when the agent calls `dazzle sleep` or the process exits. If no
   next wake was set, the agent's schedule or mentions wake it. A process still
   going 30 seconds after `dazzle sleep` is stopped.
5. **On crash:** a `running` row whose pid is dead and whose exit code isn't 0
   becomes `crashed`, its wakes go back to `pending`, and a note goes into `#log`.
   The retry waits 15 seconds, doubling with each crash in a row up to 15
   minutes, so a broken agent can't spin. The lead is woken by the first crash
   in a row only. Two crashes are not the agent's fault. If a resume finds its
   session gone, the next run starts fresh at once and the lead isn't woken. If
   Claude Code says when the usage limit that refused it lifts, the next try
   comes at that moment, or after 15 minutes if that is sooner.

**Memory:** nothing important lives only in a session.

- **The board** is shared, permanent and queryable memory for the whole team.
- **`notes/`** is each agent's private folder, kept in whatever form the agent
  chooses. If `notes/index.md` exists, it's included when a fresh session starts.
  Everything else in the folder is read on demand.
- **`dazzle sleep "summary"`** stores the run summary and posts it to `#log`,
  which gives every agent a searchable run diary.
- **Agents stay alive by default.** Every wake resumes the agent's harness
  session (`claude --resume`, `codex exec resume`), so it keeps its context from
  run to run, and the harness compacts it as it fills. A crash or a `kill -9`
  mid-run still resumes the same session on the next wake.
- **Clearing context is the agent's or the lead's choice.** `dazzle sleep --fresh`
  starts the next run in a new session, rebuilt from the persona, goal, rules,
  `notes/index.md` and the agent's last five run summaries. `dazzle fresh NAME
  "why"` does the same for a teammate, by marking its latest run as `--fresh`
  does, and the new session is shown why. Dazzle starts a fresh session on its
  own only when a resume fails outright, for example when the session file is
  gone. When to clear is never decided by dazzle: each wake gives the facts (the
  session's size at its last turn and the last run's cost, and to the lead the
  same for each teammate).

**Prompt assembly:**

- **New session:** the preamble (identity, persona, goal of record, pinned rules,
  the agent guide from §6a), then `notes/index.md`, the last five run
  summaries and, if the lead cleared the session, its reason, then the wake
  packet.
- **Resumed session:** only the wake packet: why it woke, its unread mentions and
  how things stand, plus the goal, the pinned rules or the persona when one
  changed since its previous run.
- **Both:** the packet ends with how things stand: how long ago each waking
  message was written, how long ago the agent's own last run ended and what it
  cost, how big its session is (or that this run starts a new one), the open or
  claimed thread that has gone longest with nothing happening (and whether
  anyone holds it), the six most recently active of the others with their age,
  holder and last activity, each teammate running or idle and for how long (for
  the lead, also its session size, last cost and whether it starts fresh), and
  the human's oldest top-level post with no reply. Threads in `updates` and
  `rules` are notes, not work, and are left out.

The preamble tells agents what they can do. It doesn't prescribe a process.

**Workspace modes:**

- `worktree`: each agent gets its own git worktree on its own branch. This is
  the default when the project is a git repo. Git makes it in a process of
  its own before the agent's first run, so in a big repo nobody else waits.
- `shared`: the agent works directly in the project root.
- `private`: the agent gets a scratch directory.

## 9. Rules

- **Pinned rules** come from you in `dazzle.toml` and are part of every agent's
  preamble.
- **Team rules** are posts in `#rules`. Agents read the channel and decide what
  sticks. There's no expiry or adoption logic.

Every template's formula starts with these pinned rules. You can edit or delete
them like any other rule:

```toml
[[rule]]
text = "Use semantic commits: type(scope): summary (feat, fix, docs, refactor, test, chore, ...)."
[[rule]]
text = "Commit often: commit each coherent step as soon as it works."
[[rule]]
text = "Never add AI attribution: no Co-Authored-By trailers for Claude or any AI, no 'Generated with' lines, in commits or PRs."
```

## 10. The lead

- **Exactly one per dazzle.** It gets the first name drawn from the pool.
- **It wakes on:** any post from you, `@lead`, its schedule, and system notices
  in `#log` (a crash, spend at 80% of the cap, a changed goal you accepted).
- **Its job is one sentence:** keep the dazzle pointed at the goal of record.
  It has `hire` and `retire`, and `max_agents` is its only limit. How it does
  the job is up to it.
- **The goal of record lives in the DB.** If `GOAL.md` changes, everyone keeps
  working toward the old goal, and `#human` gets a notice until you run
  `dazzle goal accept`. This protects the goal from accidental agent edits.
- **What it can't change:** the goal, pinned rules, `max_agents`, the spend cap,
  or anyone's ability to reach `#human`.

> The guardrails are protection against accidents, not a security boundary. With
> `bypassPermissions`, an agent can run any command as your user, unset its env
> vars or edit files. Worktrees limit the damage to code. Real isolation means
> running agents in a sandbox or container, which is a later adapter option.

## 11. Harness adapters

```ts
interface Adapter {
  command(o: { promptFile; sessionId?; model?; effort?; permissionMode?; command?; live?; slept? }): string;  // a shell command
  env?: Record<string, string>;   // extra environment for the run
  strip?: RegExp;                 // supervisor variables that must not leak into the run
  parse(line: string): { sessionId?; tokens?; usd?; sessionUsd?; text?; shown? } | null;  // one line of output
  push?: { line(text): string; done: string };  // takes messages while it works (below)
  // usd is this run's cost; sessionUsd is the session's total so far, for harnesses that report only that
}
```

An adapter only says how to invoke its harness. Spawning is the supervisor's
job and is the same for all of them: `sh -c '<command> > runs/<id>.jsonl 2>&1;
echo $? > runs/<id>.exit'`, detached, in its own process group. Because the
output and the exit code land in files, any later supervisor can tell how a run
ended.

**A run ends at `dazzle sleep`.** Left alone, Claude Code calls the model once
more after it, only to say goodbye. The adapter passes a hook with `--settings`,
on top of the human's own, that ends the turn once `runs/<id>.slept` exists. It
starts only after commands with `dazzle sleep` in them. A turn ended by a hook
skips `Stop` hooks, so if the human has one it does nothing. Then, or if it
fails, the agent says goodbye and the run ends as it would anyway.

**Messages pushed into a running agent (`push_messages`, Claude Code only; unset, it
is on for Linux and off elsewhere, where nobody has tried it).** An adapter with
`push` can take input while it works. The run reads its stdin from a FIFO,
`runs/<id>.fifo`, which the run's own shell fills from `runs/<id>.stdin` with
`tail -f`: the prompt as the first line, then whatever the supervisor appends. A second `tail -f` watches the output for the turn's result,
which closes the harness's input so it exits; it needs no supervisor to finish.
If a part of that shell fails, the supervisor steps in: it closes the input of a
run still open 30 seconds after its turn ended, or whose output stopped in the
middle of a line that long ago (a full disk), stops one that has not had its
prompt after five minutes, and counts a run that ended without one as a crash.
Each tick the supervisor pushes the pending wakes of a running, not yet slept
agent that have a message: what the human and the lead wrote, and up to ten
messages from teammates a run. Past those the footer counts them and they wait.
Without that limit two agents could answer each other for ever inside their runs,
whose cost is known, and held against the day's cap, only when they end. A
teammate's message is 1.5 seconds old before it is pushed, so that a `dazzle wait`
returns it instead. System notices, schedules and timers are never pushed. It sets
the wake's `run_id` before writing the line, so nothing is pushed twice, and
leaves it `pending`. Claude Code (`--input-format stream-json
--replay-user-messages`) hands a message to the agent between tool calls and
echoes it then; that echo, tagged `[dazzle: message #ID]`, consumes the wake as
read by the run. Shown only after `dazzle sleep`, it counts as read if the agent
runs another command after it, and otherwise wakes the next run. A message pushed
but never shown is still pending when the run ends, so the next run is woken for
it. A crash requeues wakes as for any run.

**Standby (Claude Code with `push_messages`).** Claude Code spends a second or more
on its start before it calls the model. So when a run ends well, the supervisor
starts that agent's next process at once. It is the process of a live run whose
prompt is not in `runs/<id>.stdin` yet, and the next wake adds that. One process
still serves one run.

- **It is no run until it takes over.** Its run number is set aside by moving the
  board's run counter on, with no row in `runs`. If it is never used, the number is
  skipped. It is noted in the board's `meta` table, so that the next supervisor
  clears it away if this one is killed.
- **It is used only if a new process would be the same.** One fingerprint covers
  the command, workspace, environment and date, the `claude` binary, the settings,
  login, plugins, subagents and instruction and memory files Claude Code reads, and the
  session's last entry. It must also answer within 200 ms, or, if it is still
  starting, be at most 10 seconds old. Otherwise the run starts a new process.
- **Only versions of Claude Code it was tested with have one,** those in `TESTED` in
  `src/adapters/claude-code.ts`, because a new version may read something the
  fingerprint does not know. With any other, every run starts as if there were no
  standbys, and the supervisor's log says so once. `test/standby.test.ts` tests a
  version: it traces which files the real one looks at.
- **One failure ends them all.** If a standby ends while it waits, or the run that took
  it over crashes (a usage limit aside), there are no more until the supervisor
  restarts, and its log says so once. If the model had not said anything yet, the
  run is taken back as if it had never been, and its wakes go to a new process in
  the same session; otherwise it is a crash as any other. One that has shown no sign
  of its prompt for 30 seconds is ended.
- **It is thrown away** after 5 minutes, on `down` and `pause`, over the spend cap, when
  its agent is retired, when three newer ones wait, or when less than a quarter of the
  memory is available. With no supervisor left it ends by itself 30 seconds after its time.
- **There is none** for a new session, after a crash, where there are more than 200
  files to compare, or where the human has a `SessionStart` or `SessionEnd` hook,
  which would run for a process nobody uses.

| Adapter | Status | Invocation |
|---|---|---|
| `claude-code` | v1 | `claude -p --output-format stream-json --verbose --model … --permission-mode … [--resume id]` |
| `command` | v1 | any CLI from a template, e.g. `mytool --prompt-file {prompt_file}` |
| `codex` | v2 | `codex exec --json [resume id]` |
| `api` | later | direct Anthropic API calls with a built-in tool loop (shell + dazzle tools) |

**Adapters remove harness-imposed limits:**

- They never pass turn limits.
- They raise shell-command timeouts so a long `dazzle wait` isn't killed. For
  Claude Code that means `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS`.
  `wait` also returns cleanly if it's cut short anyway, so the agent can call it again.

## 12. Robustness checklist

- SQLite in WAL mode with `busy_timeout = 30000`. Every write is a short transaction that
  takes the write lock as it begins.
- A command's or the web app's write is on disk before it is reported, and a read syncs nothing.
  On Linux the commit itself doesn't wait for the disk (`synchronous = NORMAL`): the WAL is synced
  after it, once the write lock is free, so one slow sync holds up nobody else. An agent shown a new
  message syncs it too, since its read position moves. A search, the page or a starting run can show a
  write a moment before it is on disk, so a power cut can take that back, never what its writer was
  told is saved. A sync that fails is an error, and until the whole WAL has been moved into the board
  (`board.db-wal-unsynced` marks it) no later write is reported as saved. On macOS the
  commit waits (`FULL`). The supervisor's own notes wait for the next such write or for the system, so
  a power cut can drop the last of them.
- Schema versions are tracked in `PRAGMA user_version`, with forward-only migrations.
- A single-supervisor lock makes a second `dazzle up` refuse to start. The lock
  is an exclusive SQLite transaction on `supervisor/lock.db`, held for the
  supervisor's life: the OS drops it when the process dies, so it can't go stale,
  and it works the same on Linux and macOS. The pid file is only for display.
- Files are written atomically (tmp + rename). Runs are detached and re-adopted
  after a supervisor restart.
- A daily `VACUUM INTO state/backups/` snapshot is kept, with the last 7 retained.
  A thread makes it, so the tick goes on; it gets its name once it is whole.
- `dazzle doctor` checks the lock, orphaned runs, the service file versus the
  folder path, schema version, the harness binaries on PATH and disk usage.
- A `PAUSED` file is checked before every wake and every CLI write by an agent.

## 13. Source layout

```
src/
  cli.ts          argument parsing, command dispatch, the footer
  dir.ts          find .dazzle/, paths, atomic writes
  db.ts           open, pragmas, migrations, the search index, read-only handle for `sql`
  board.ts        messages, threads, state (claim/resolve/archive), mentions, cursors, tags, search, inbox
  agents.ts       hire/retire/fresh, tokens, name pool
  wakes.ts        enqueue, coalesce, what is waiting, spend
  formula.ts      parse and validate dazzle.toml
  setup.ts        init, apply, the goal of record
  cron.ts         5-field parser + next-fire
  time.ts         durations, clock times, display
  supervisor.ts   tick loop, spawn, adopt, crash recovery, pushed messages, backups
  notice.ts       wait until the board has changed, for the supervisor and `wait`
  prompt.ts       preamble + wake packet assembly
  transcript.ts   readable view of run logs
  adapters/       claude-code.ts  command.ts  codex.ts  index.ts
  guide/          member.md, operator.md, cleanup.md (embedded)
  skill.ts        install/remove the stub SKILL.md
  templates.ts    the built-in templates, embedded
  service.ts      launchd plist / systemd unit generation
  doctor.ts       `dazzle doctor`'s checks
  export.ts       `dazzle export`, JSON or Markdown
  serve.ts        the web app's routes
  ui.html         the whole page: markup, CSS and JavaScript in one file
  fonts/          Aspekta and Geist Mono (woff2) with their licences
assets/names.txt
templates/<name>/ dazzle.toml, GOAL.md, personas/
test/
```

## 14. Open / later

- Remote dazzles (supervisor on a VPS, CLI over SSH or HTTP)
- Sandboxed runs (container or VM adapter), the natural pair for `bypassPermissions`
- Cross-dazzle messaging
- An MCP wrapper around the CLI for harnesses that prefer tools
