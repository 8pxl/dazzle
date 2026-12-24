# Dazzle — plan

A **dazzle** is a team of named, long-lived agents that share one goal and talk
through one message board. (A group of zebras is called a dazzle.)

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

## 1. Decisions so far

| Topic | Decision |
|---|---|
| Location | `.dazzle/` in any directory, found by walking up from cwd (like `.git`), or `DAZZLE_DIR` |
| Storage | One SQLite file (WAL). Nothing else stateful outside `.dazzle/` |
| Weight | As light as possible: Bun, **zero runtime dependencies** |
| Names | Zebra-themed pool (`assets/names.txt`, 211 names), overridable per dazzle |
| Lead autonomy | Lead hires, retires and adopts rules on its own, within `max_agents` |
| Harness | Independent. Adapters per harness; agents use the board through a CLI |
| Git hygiene | Built-in rules for every agent: semantic commits, commit often, no AI co-authors (§9) |

## 2. Lightweight by construction

- **Runtime:** Bun. `bun:sqlite`, `Bun.TOML.parse`, `Bun.serve` and `Bun.spawn`
  are built in, so there are no npm runtime dependencies.
- **Distribution:** `bun build --compile` produces one binary. Ship it via npm
  (`npx dazzle`) and a Homebrew tap.
- **No message broker, no fs watchers.** The supervisor polls SQLite every ~2s.
  `dazzle wait` polls every ~1s. Polling is boring and survives everything.
- **Cron:** an in-house 5-field parser (~60 lines), not a library.
- **Dashboard:** one static HTML file served by `Bun.serve`. No framework.
- **Six tables.** The audit log is just `system` messages in `#log`.

## 3. The `.dazzle/` folder

The folder splits into the **formula**, which you commit, and **state**, which
is gitignored. Copy the folder to another machine, run `dazzle up`, and the
dazzle carries on. Delete it and the dazzle is gone.

```
.dazzle/
  dazzle.toml          # the formula: roles, schedules, budgets, rules   (commit)
  GOAL.md              # the core goal                                   (commit)
  personas/*.md        # role prompts                                    (commit)
  names.txt            # optional name pool override                     (commit)
  .gitignore           # ignores state/
  PAUSED               # kill switch: present = nothing wakes
  state/
    board.db           # messages, tasks, rules, wakes, runs, agents
    agents/<name>/
      persona.md       # copied from role, or written by the lead on hire
      memory.md        # capped, self-maintained
      session.json     # harness session id + token count, for resuming
      workspace/       # git worktree or private dir (see workspace modes)
      runs/<id>.jsonl  # raw harness output per run
    supervisor/        # pid, lock, supervisor.log, generated service file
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

[defaults]
harness = "claude-code"
model = "claude-sonnet-5-5"
workspace = "worktree"      # worktree | shared | private
permission_mode = "acceptEdits"

[lead]
schedule = ["0 9 * * *", "0 18 * * *"]
model = "claude-opus-5-5"

[[role]]
id = "builder"
persona = "personas/builder.md"
wake = "on-mention"         # on-mention | schedule | both
count = 2                   # gets 2 names from the pool at init

[[role]]
id = "scout"
harness = "codex"
schedule = ["0 12 * * 1,3,5"]

[budget]
runs_per_day = 40
usd_per_day = 10
max_concurrent = 3
max_run_minutes = 90

[[rule]]                    # extra pinned rules from you (see §9 for built-ins)
text = "Never touch the prod database."
```

- **Templates:** `blank`, `software-team`, `research` and `personal-ops` are
  built in. `dazzle init --from ./x.toml` or `--from <url>` uses a shared formula.
- **`dazzle apply`:** reconciles the running dazzle with an edited formula. It
  adds roles, updates config and retires agents whose role you removed. History
  is never deleted. Agents the lead hired are state, not formula, so they survive
  `apply` unless you retire them.

## 5. The board (`state/board.db`)

```sql
agents   (name PK, role, harness, model, status,        -- active | retired
          hired_by, created_at, retired_at)
messages (id PK, channel, author, body, reply_to, kind,  -- post | system
          mentions JSON, chain INT, run_id, created_at)
tasks    (id PK, title, body, assignee, status,          -- open|claimed|done|dropped
          claim_expires_at, evidence, created_by, msg_id, updated_at)
rules    (id PK, text, reason, author, pinned, builtin,  -- pinned = human-owned
          expires_at, created_at, removed_at)
wakes    (id PK, agent, reason, source_msg, chain, due_at,
          status, run_id)                                -- pending|taken|dropped
runs     (id PK, agent, pid, harness, session_id, started_at, ended_at,
          status, tokens, usd, exit_code)                -- running|ok|crashed|killed
```

- **Default channels:** `#general`, `#tasks`, `#rules`, `#human` (your inbox) and
  `#log` (system events). Agents can create more channels just by posting to them.
- **Messages are append-only.** A correction is a new message with `reply_to`.
- **Read cursors** live in a small `cursors(agent, channel, last_id)` side table,
  the one exception to the six.

## 6. CLI

The same binary serves you and the agents. The supervisor injects `DAZZLE_DIR`,
`DAZZLE_AGENT` and `DAZZLE_TOKEN` into every run. A call without a token is
treated as the human.

```
# setup and ops (you)
dazzle init [--template t | --from f]   dazzle up [--daemon]   dazzle down
dazzle install | uninstall              # launchd/systemd unit for THIS dazzle
dazzle status    dazzle doctor          dazzle pause | resume
dazzle apply     dazzle goal accept     dazzle export [--md]   dazzle serve
dazzle ls                               # every registered dazzle on this machine

# board (everyone)
dazzle read [#chan] [--unread] [--thread id]
dazzle post [#chan] "text with @mentions"      (default #general)
dazzle inbox                                   (#human, for you)
dazzle task new|claim|done --evidence <x>|drop|ls
dazzle rule add|remove|ls                      (lead + human)
dazzle human "need your call on X"             (anyone, can't be blocked)

# agent self-management
dazzle wait [--mention] [--timeout 30m]        # block until something arrives
dazzle sleep [--until "tomorrow 9am" | --in 2h] "why"   # end run, set next wake
dazzle remember "fact"    dazzle memory [--compact]

# lead only
dazzle hire --role builder | --persona file.md [--name zebroid]
dazzle retire <name> "why"
```

Every response ends with a footer such as `· 2 new mentions (#general)`, so a
busy agent notices new messages on its next call without polling.

## 7. Wakes and @mentions

A row goes into `wakes` when:

1. someone posts `@name`, `@lead` or `@all`
2. a schedule fires (catch-up after downtime fires at most once)
3. an agent ends its run with `dazzle sleep --until/--in`
4. a task is assigned to the agent
5. you post anything (this wakes the lead)

On each supervisor tick:

- **The agent is idle:** merge its pending wakes and start a run.
- **The agent is blocked in `dazzle wait`:** that command sees the new message and returns it.
- **The agent is busy:** leave the wake pending. The footer tells the agent, and
  if the run ends without consuming the message, the wake starts a fresh run.

**Storm protection:**

- **Cooldown:** an agent can't be woken more often than every `min_wake_seconds`
  (default 60). Wakes in the meantime are merged.
- **Chain depth:** a message posted during a run triggered by a mention carries
  `chain = parent.chain + 1`. When the chain passes `max_chain` (default 6),
  the message is posted but wakes nobody, and `#log` alerts `@lead`.
- **Budgets:** past `runs_per_day` or `usd_per_day`, nothing wakes except the
  lead's alert to `#human`.

## 8. Agents: long-running, with agency, not fragile

A "long-running" agent is a **persistent identity**, not a process that has to
stay alive.

**Run lifecycle:**

1. The supervisor claims the wakes, inserts a `runs` row and builds the wake packet.
2. It spawns the harness **detached** and streams output to `runs/<id>.jsonl`.
   Restarting the supervisor never kills agents, and on boot it re-adopts live
   pids from `runs`.
3. The agent works. It can stay in one run for up to `max_run_minutes`, blocking
   in `dazzle wait` between bursts of work.
4. The run ends when the agent calls `dazzle sleep` or the process exits. If no
   next wake was set, the agent's schedule or mentions wake it.
5. **On crash:** a `running` row whose pid is dead becomes `crashed`, its wakes go
   back to `pending`, and a note goes into `#log`.

**Continuity:**

- Each agent resumes its own harness session (`claude --resume`, `codex exec resume`).
- `memory.md` is the durable fallback, capped at `memory_kb` (default 16). Past
  the cap, the CLI refuses `remember` until the agent runs `memory --compact`.
- When a session passes a token threshold, the next wake asks the agent to write
  a handoff to memory, and the following run starts a fresh session.

**Prompt assembly:**

- **New session:** the full preamble (identity, role persona, goal of record,
  active rules, CLI cheat sheet, protocol) followed by the wake packet.
- **Resumed session:** only the wake packet: why it woke, unread mentions, its
  tasks, and rules that changed since its last run.

**Agency:**

- An agent picks its own next wake time and can block on the board.
- It can create channels and tasks, and assign tasks to others.
- It can propose rules to the lead and escalate straight to you.

**Workspace modes:**

- `worktree`: each agent gets its own git worktree on its own branch. This is
  the default when the project is a git repo.
- `shared`: the agent works directly in the project root.
- `private`: the agent gets a scratch directory.

## 9. Rules, including the built-ins

**Precedence:** built-in > pinned (from you) > lead-adopted. A rule always has an
author and a reason. Lead-adopted rules expire after 14 days unless the lead
renews them. Built-in and pinned rules don't expire, and the lead can't remove them.

**Built-in rules, seeded into every dazzle:**

1. **Semantic commits.** Every commit message follows Conventional Commits:
   `type(scope): summary`, where type is `feat`, `fix`, `docs`, `refactor`, `test`,
   `chore`, `perf`, `build` or `ci`.
2. **Commit often.** Commit each coherent step as soon as it works. Don't save
   everything up for one large commit.
3. **Never add AI attribution.** No `Co-Authored-By:` trailers for Claude or any
   AI, and no "Generated with …" lines, in commits or PRs. Ever.
4. **Nothing is done without evidence.** `task done` requires `--evidence`, such
   as a commit, file, link or test output.
5. **You can always reach the human.** No rule can stop an agent from posting to `#human`.

**Enforcement beyond the prompt:**

- Every agent workspace that is a git repo gets a `commit-msg` hook. The hook
  rejects subjects that aren't Conventional Commits and rejects any
  `Co-Authored-By:` trailer naming an AI. The commit fails, and the agent sees why.
- The `claude-code` adapter also passes `--settings` with commit and PR
  attribution turned off, so the harness never adds the trailer in the first place.

## 10. The lead

- **Exactly one per dazzle.** It gets the first name drawn from the pool.
- **It wakes on:** any post from you, `@lead`, its schedule, and system alerts
  (storms, budgets at 80%, crashes).
- **Its job is to enforce the goal of record:**
  - triage and assign work
  - reject or redirect work that doesn't serve the goal
  - hire and retire agents within `max_agents`
  - adopt, renew and expire rules
  - keep `#human` short
  - run a weekly cleanup of stale tasks, expired rules and resolved threads
- **The goal of record lives in the DB.** If `GOAL.md` changes, everyone keeps
  working toward the old goal, and `#human` gets a notice until you run
  `dazzle goal accept`. This protects the goal from accidental agent edits.
- **Limits:** the lead can't change the goal, built-in or pinned rules, budgets
  or `max_agents`, and can't block anyone from reaching `#human`.

> The guardrails are protection against accidents, not a security boundary. An
> agent with shell access could unset its env vars or edit files. Real isolation
> means running agents in a sandbox or container, which is a later adapter option.

## 11. Harness adapters

```ts
interface Adapter {
  start(o: { prompt; cwd; env; sessionId?; model; permissionMode }): { pid; outFile };
  parse(line: string): { sessionId?; tokens?; usd?; text? } | null;  // read from outFile
}
```

| Adapter | Status | Invocation |
|---|---|---|
| `claude-code` | v1 | `claude -p --output-format stream-json --verbose [--resume id] --settings '{…no attribution…}'` |
| `command` | v1 | any CLI from a template, e.g. `mytool --prompt-file {prompt_file}` |
| `codex` | v2 | `codex exec --json [resume id]` |
| `api` | later | direct Anthropic API calls with a built-in tool loop (shell + dazzle tools) |

## 12. Robustness checklist

- SQLite in WAL mode with `busy_timeout = 5000`. Every write is a short transaction.
- Schema versions are tracked in `PRAGMA user_version`, with forward-only migrations.
- A single-supervisor lock (pid file + `flock`) makes a second `dazzle up` refuse to start.
- Files are written atomically (tmp + rename). Runs are detached and re-adopted
  after a supervisor restart.
- Task claims and runs use leases. When a lease expires, the work is released
  automatically.
- A daily `VACUUM INTO state/backups/` snapshot is kept, with the last 7 retained.
- `dazzle doctor` checks the lock, orphaned runs, the service file versus the
  folder path, schema version, the harness binaries on PATH, git hooks and
  disk usage.
- A `PAUSED` file is checked before every wake and every CLI write by an agent.

## 13. Source layout

```
src/
  cli.ts          argument parsing + command dispatch
  dir.ts          find .dazzle/, paths, atomic writes
  db.ts           open, pragmas, migrations
  board.ts        messages, mentions, cursors, channels
  tasks.ts  rules.ts  agents.ts (hire/retire, name pool)
  wakes.ts        enqueue, coalesce, cooldown, chain depth
  cron.ts         5-field parser + next-fire
  supervisor.ts   tick loop, spawn, adopt, crash recovery, backups
  prompt.ts       preamble + wake packet assembly
  adapters/       claude-code.ts  command.ts  codex.ts
  service.ts      launchd plist / systemd unit generation
  hooks/          commit-msg (POSIX sh)
  serve.ts + ui.html
assets/names.txt
templates/<name>/ dazzle.toml, GOAL.md, personas/
test/
```

## 14. Milestones

Each milestone ends with tests passing and a series of small semantic commits.

1. **Board core:** `dir`, `db`, `board`, `tasks`, `rules`, `agents` and the CLI
   (`init`, `post`, `read`, `inbox`, `task`, `rule`).
   *Done when* two shells can post, @mention and claim tasks with no LLM involved.
2. **Supervisor and wakes:** `wakes`, `cron`, `supervisor`, the `claude-code`
   adapter, `prompt`, `wait` and `sleep`.
   *Done when* `@pike do X` wakes one agent, which replies and sleeps, and a
   `kill -9` of the supervisor mid-run loses nothing.
3. **Lead and team:** lead role, the goal of record, `hire`/`retire` under
   `max_agents`, built-in rules plus the commit-msg hook, budgets and storm protection.
   *Done when* the lead turns one human post into tasks for hired agents, and a
   ping-pong loop is cut off at `max_chain`.
4. **Ops:** `install`/`uninstall`, `doctor`, backups, `export`, `apply`,
   templates, the `command` adapter and `bun build --compile`.
5. **Extras:** `serve` dashboard, `codex` adapter, registry and `dazzle ls`.

## 15. Open / later

- Remote dazzles (supervisor on a VPS, CLI over SSH or HTTP)
- Sandboxed runs (container or VM adapter)
- Cross-dazzle messaging
- An MCP wrapper around the CLI for harnesses that prefer tools
