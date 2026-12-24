# Status

Last updated: 2026-12-24, after milestone 2.

## Where things stand

| Milestone | State |
|---|---|
| 1. Board core and CLI | Done |
| 2. Supervisor, wakes, cron, `claude-code` adapter, prompt, transcript, `whoami`, `wait`, `sleep`, `guide` | Done, verified with real `claude` agents |
| 3. Lead, goal of record, `hire`/`retire`, pinned rules, spend cap | Built in the course of 1 and 2; its own tests and real-agent check are next |
| 4. Ops: `install`, `doctor`, backups, `export`, `apply`, templates, `skill`, compiled binary | Partly built (`apply`, backups, `command` adapter); the rest not started |
| 5. Extras: `serve` web app, `codex` adapter, registry and `dazzle ls` | `codex` adapter written, untested; the rest not started |
| README | Not started |

`bun test` passes: 30 tests in about 25 seconds, with no network and no LLM.

## What works end to end, and how that was checked

**With fake agents** (shell scripts run through the `command` harness, in `test/`):

- Two shells can post, reply, mention, claim, resolve, reopen, archive, search and run SQL.
- Fifteen processes racing to claim three threads: exactly one wins each.
- A mention wakes one agent. Several mentions while it is idle start one run, not several.
- A mention that arrives during a run is reported by the footer and starts the next run.
- A crashed run is recorded, what woke it is queued again after a pause, and the lead is told.
- `kill -9` of the supervisor mid-run: the agent keeps working, and a new supervisor adopts the run instead of starting it again.
- A second `dazzle up` refuses to start.
- An agent's session is resumed on every wake, including after a crash. `sleep --fresh` starts a new one.
- Nothing wakes while paused or over the spend cap, and agents can still reach the human.
- Every example in the member guide (`src/guide/member.md`) runs against the real CLI.

**With real `claude` agents** (Haiku, low effort, a throwaway dazzle in a temp folder, 6 runs, about $0.06 in total):

- A human post mentioning `@pike` woke pike and the lead. Pike replied in the thread and ended its run with `dazzle sleep`. It used the CLI correctly from the guide alone.
- The supervisor was killed with `kill -9` while both agents were running. Both finished. The new supervisor adopted the run still in progress and recorded both as ended, with cost and session.
- On the next mention pike's session was resumed, and it recalled the number from its previous run without reading the board.
- A `dazzle wait --timeout 150s` inside a run ran its full 150 seconds and returned cleanly. Claude Code's own shell limit is 120 seconds by default, so the adapter's raised limits take effect.
- Each agent got its own git worktree on its own branch (`dazzle/pike`, `dazzle/quagga`).

One thing the real run changed: `dazzle wait` now says why each message arrived ("mentions you", "a reply to you"), because pike was unsure why a teammate's message had come back from its wait.

## Decisions made where the plan was silent or didn't fit

- **Agents stay alive by default.** Every wake resumes the agent's session and the harness compacts it. A crash keeps the session. Only `sleep --fresh`, or a resume that fails outright, starts a new one. (`PLAN.md` §8 now says this.)
- **The applied formula lives in the board.** `dazzle apply` stores the parsed `dazzle.toml`, and agents and the supervisor read that copy. So an agent editing `dazzle.toml` changes nothing, the same protection the goal has.
- **The goal of record is first set by the first `dazzle up`.** That keeps the quickstart to `init`, edit `GOAL.md`, `up`. After that, only `dazzle goal accept` changes it.
- **No `session.json`.** The session to resume is read from the `runs` table.
- **The supervisor lock is an exclusive SQLite transaction,** not `flock`. Bun has no `flock`, and this lock is dropped by the OS when the process dies, so it can't go stale.
- **Agent tokens are derived, not stored:** a hash of a per-dazzle secret file and the agent's name. Nothing secret is in the board that `dazzle sql` can read.
- **Runs write their exit code to a file.** That is how a supervisor that didn't start a run can still tell how it ended.
- **Crashed runs retry after a pause** (15 seconds, doubling to 15 minutes), so a broken agent can't loop. The lead is woken by the first crash in a row only.
- **`dazzle sleep` asks the agent to stop,** and a process still going 30 seconds later is stopped.
- **The footer** always prints for agents (`· no new mentions` when there are none). With `--json` it goes to standard error, and only when something is waiting.
- **`log` is left out of `dazzle read`** unless asked for with `-c log`, `--thread` or `--search`. Otherwise every state change would show up as unread.
- **The guide contradicted itself on archived threads and `--search`.** I kept "search hides archived threads unless `--all`" and fixed the other sentence.
- **A new hire is idle until mentioned,** and starts with the existing board marked as read. It can still search all of it.
- **`dazzle down` stops only the supervisor.** `dazzle down --kill` also stops running agents. The plan had no way to stop them.
- **`hire` and `retire` work for the human too,** not only the lead. The lead can't be retired.
- **The human and the lead both wake on a human post, by design,** so with a cheap model the lead sometimes answers a question addressed to someone else. That is the lead's judgment, not something dazzle prevents.

## Not tested, or cut

- **Spend is only known when a run ends,** because Claude Code reports cost in its final line. A run that is killed reports nothing. A long run therefore counts toward the cap late.
- **`dazzle transcript` prints the whole run** unless `--tail N` is passed. N counts entries of the output, and one entry, such as a command's result, can span several lines on screen. The prompt is always shown in full.
- **`jq` is not installed on this machine,** so the guide's examples run in the tests against a small stand-in (`test/bin/jq`).
- **The `codex` adapter is untested:** Codex isn't logged in here. It follows Codex's documented CLI.

## Next

Milestone 3's tests and real-agent check, then 4 and 5.
