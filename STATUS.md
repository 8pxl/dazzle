# Status

Last updated: 2026-12-25. What is built, what was decided where the plan was
silent, and what is untested. `PLAN.md` says what dazzle is.

## Built

| Part | State |
|---|---|
| Board core and CLI | Done |
| Supervisor, wakes, cron, `claude-code` adapter, prompt, transcript, `whoami`, `wait`, `sleep`, `guide` | Done, checked with real `claude` agents |
| Lead, goal of record, `hire`/`retire`/`fresh`, pinned rules, spend cap | Done, checked with real `claude` agents |
| Ops: `install`/`uninstall`, `doctor`, backups, `export`, `apply`, templates, `command` adapter, `skill`, compiled binary | Done. systemd checked for real; launchd as text only |
| `serve` web app, registry and `dazzle ls`, full-text search, tags, `push_messages`, `cleanup` | Done |
| `codex` adapter | Written, never run against a real Codex |

`bun run test` runs with no network and no LLM, and `bunx tsc --noEmit` is clean.
`bun run build` produces `dist/dazzle`.

## Decisions

- **Agents stay alive by default.** Every wake resumes the agent's session and the harness compacts it. A crash keeps the session. Only `sleep --fresh`, the lead's `dazzle fresh NAME`, or a resume that fails outright starts a new one.
- **The applied formula lives in the board.** `dazzle apply` stores the parsed `dazzle.toml`, and agents and the supervisor read that copy. So an agent editing `dazzle.toml` changes nothing, the same protection the goal has.
- **The goal of record is first set by the first `dazzle up`.** That keeps the quickstart to `init`, edit `GOAL.md`, `up`. After that, only `dazzle goal accept` changes it.
- **No `session.json`.** The session to resume is read from the `runs` table.
- **Every wake packet says how things stand** (`PLAN.md` §8), because an agent can't see time pass. "Unanswered" means a thread the human started that has no reply from anyone and isn't archived. `updates` and `rules` are left out of the thread lists, as notes rather than work. A resumed session is sent its persona again when the file under `state/agents/NAME/` is newer than the previous run's start, as for the goal and the rules.
- **A run is charged what it cost, not its session's total.** `claude -p --resume` reports the whole session's cost so far, so the supervisor charges a run that total less what the agent's earlier runs in the same session were charged. A run that reported nothing, such as a killed one, is counted in the next run's share. Tokens need no such step: Claude Code reports them per run.
- **The built-in personas carry what this team learned about process.** The lead (built in, and in every template) decides how much process each task gets, weighing time, what each step costs and a working main branch, and passes on to the human only what is theirs to decide. The builder carries a change all the way to the main branch unless the lead arranged otherwise, and the reviewer and the skeptic do one pass and fix small things themselves. Personas don't stack, so this repository's own personas in `.dazzle/personas/` are written for it: they start from the software-team ones and add a "Building dazzle" section.
- **The supervisor lock is an exclusive SQLite transaction,** not `flock`. Bun has no `flock`, and this lock is dropped by the OS when the process dies, so it can't go stale.
- **A command waits up to 30 seconds for the board's write lock** before it fails with "database is locked". It was 5 seconds, and a human's post once failed during a deploy on the Pi, most likely while the kernel flushed the 105 MB binary to the SD card and a writer stalled mid-commit with the lock held. Every transaction takes the write lock as it begins (`immediate`), and no query is left half-read, so the wait covers every write.
- **The supervisor and `dazzle wait` notice a change at once,** through a file watcher on `state/`, and keep their old polling as the safety net. The watcher only says when to look: SQLite writes a commit to disk before others can see it, so `PRAGMA data_version` is asked again at growing gaps after an event, and it doesn't change for the supervisor's own writes, so they can't keep it busy. Watching for each wait anew costs about 0.1 ms and means a watcher that died or lost its folder is replaced by the next wait. Two messages for an idle agent more than about 50 ms apart now start a run for the first alone; before, the 2 second tick sometimes gathered them. On one real evening that was 1 of 113 runs started for an idle agent by a message (545 ms apart), so there is no rule that holds a wake back: one that catches several posts in a single shell line needs about 400 ms, on every message.
- **Agent tokens are derived, not stored:** a hash of a per-dazzle secret file and the agent's name. Nothing secret is in the board that `dazzle sql` can read.
- **Runs write their exit code to a file.** That is how a supervisor that didn't start a run can still tell how it ended.
- **Crashed runs retry after a pause** (15 seconds, doubling to 15 minutes), so a broken agent can't loop. The lead is woken by the first crash in a row only.
- **`dazzle sleep` asks the agent to stop,** and a process still going 30 seconds later is stopped.
- **The footer** always prints for agents (`· no new mentions` when there are none). With `--json` or `--id` it goes to standard error, and only when something is waiting.
- **`log` is left out of `dazzle read`** unless asked for with `-c log`, `--thread` or `--search`. Otherwise every state change would show up as unread.
- **A new hire is idle until mentioned,** and starts with the existing board marked as read. It can still search all of it.
- **`dazzle down` stops only the supervisor.** `dazzle down --kill` also stops running agents. The plan had no way to stop them.
- **`hire` and `retire` work for the human too,** not only the lead. The lead can't be retired.
- **A human post wakes the lead as well as anyone it mentions, by design,** so with a cheap model the lead sometimes answers a question addressed to someone else. That is the lead's judgment, not something dazzle prevents.
- **The registry is a plain file,** `~/.config/dazzle/registry` (or under `$XDG_CONFIG_HOME`), one dazzle per line. `dazzle ls` drops entries whose folder is gone.
- **The operator guide is built,** not left for later: `dazzle guide --operator`, and `dazzle skill setup` points an outside agent at it.
- **`dazzle init` adopts a committed `.dazzle/`.** `state/` isn't committed, so a fresh clone has a formula and no board. `init` there keeps the files and creates only the state. Without this a cloned repository could not start its own dazzle.
- **The inbox is what was filed for you,** by the kind its sender gave it: questions, then updates. Your own posts have no kind, so they never appear. Messages from before kinds existed were given one by a migration, from their channel and mentions.
- **Tags label a thread, and live in their own table.** `tags (thread_id, tag)` came in as a second migration that adds the table and touches no existing row, so tagging never changes a message. Any word works, lowercased, with a space turned into a hyphen. `post --tag a,b` sets tags on a new thread without a log line, since the thread itself is the record; every later `dazzle tag` or `--remove` that changes something is logged. Every message carries its thread's tags as `.tags`. The web app shows them and filters by one, but can't set them: the request asked only for showing and filtering there.
- **`serve`'s write protection is three small checks,** not a login: it listens on 127.0.0.1 unless `--host` is given; a write must be JSON (which a form on another site can't send) from the page's own origin; and a page bound to this machine answers only to this machine's names. Anyone who can reach the port can still post as you, and the README says so.
- **An open page asks once and is told at once.** `serve` holds its question until a short revision string changes, 30 seconds at most, and the page asks again; the answer is only what changed since the board the page has: rows it already has come as their place in its old list. The server remembers hashes of the last 20 boards it sent; a page with any other board gets all of it. Each such answer carries a checksum of the whole board, and a page that ends up with anything else asks for all of it. While it holds, the server sends a space every two seconds at least, so a page notices a hung line about as soon as before and nothing on the way cuts an idle one. A line that hands an answer on only when it is complete, as some proxies do, never brings those spaces: a page whose first questions bring nothing for ten seconds, while a plain one right after is answered, asks every two seconds until it is loaded again. A browser allows six connections to a server, so only four questions per client address are held. Devices behind one address share those four, and so does everyone when a proxy runs on the same machine; the other windows ask every two seconds. In a burst a page redraws about every two seconds. No websockets.
- **What you type in the web app is kept on your device until the server has it.** One draft for each thread and one for a new thread, in the browser's `localStorage` under the dazzle's name, so going back, a reload or a phone dropping the tab loses nothing. A draft is removed once its message is on the board. Where storage is forbidden or full a draft lasts as long as the page, and the page then doesn't reload itself. Two tabs share a thread's draft, and the last one typed in is the one kept. Every post and reply from the page carries a random key, stored in `meta` in the same transaction, so no schema change was needed, it holds over a restart and between two servers, and sending again is always safe. What you send shows in the next frame, marked "Sending…" until the answer or the next poll brings it from the board, or "Not sent" with the reason, "Send again" and "Edit". Messages to one thread go one after the other, so they keep their order, and when one gets no answer those behind it wait for you too. After "Not sent" the message may still have arrived: the page looks when the board changes, finds it by its key and drops the mark. The index lists what is on its way or not sent, and counts what is not sent beside its name. The keys are never cleared out: about 50 bytes for each message sent from the page. The page gives up on an answer after ten silent seconds; resolving, archiving and moving have no key and still wait, as they might have been carried out.
- **An agent's page shows its notes, read only.** `serve` lists the agent's `notes/` folder and reads only the regular files directly in it, index.md first, opening each without following links, so a link or a subfolder shows nothing and no path ever comes from the request. A note over 100,000 characters is cut short. The files are read on each fetch of the page, which happens when the board changes and every couple of seconds while the agent is running, which is when it writes them.
- **An open page reloads itself when the server sends a different page.** The polled state carries `build`, a hash of `src/ui.html` as this server has it, so a restart on a new binary with an unchanged page doesn't reload anything. The tab waits until no field holds typed text, then reloads. A reload starts at the top of the page. Only pages loaded after this change do this: a tab that is already open runs the old code, which doesn't check. Checked in headless Chromium: with a draft typed, a server restarted on a changed page left the tab alone for 6 seconds, and the tab reloaded onto the new build once the draft was cleared.
- **The web app is one file,** `src/ui.html`, with its CSS and JavaScript inline, imported into the binary as text. The fonts are embedded files, 53 KB together.
- **Search is an FTS5 index, not a numbered migration.** `messages_fts` reads its text from `messages` and one insert trigger keeps it in step (bodies are never changed or deleted, so no other trigger is needed). It is created, and filled from the existing messages, whenever a board is opened with FTS5 and without the trigger. Without FTS5 the trigger is dropped so posting keeps working. A numbered migration would have made a board unopenable on a SQLite without FTS5.
- **A search is translated, not passed to FTS5 as it is.** Each word or `"phrase"` is quoted, so punctuation is plain text and nothing is a syntax error. `OR` works, a bare `AND` is ignored because adjacent words already mean AND, and FTS5's `NOT`, `NEAR` and column filters aren't offered. Punctuation inside a word joins its parts into a phrase: `rate-limit` is `"rate limit"`.
- **Search results are best match first** (bm25, then newest), unlike the rest of `read`, which puts the newest last. The text output shows the matching passage with matches in `[brackets]` instead of the whole body; `--json` has both `.body` and `.snippet`.
- **`--open`, `--mine` and `--resolved` with `--search` narrow by the state of the thread a match is in**, replies included, instead of listing threads.
- **The web app's search lists threads, not the log.** Its matches stand in for the index's rows, and the log repeats a thread's title on every claim, resolve and archive, so log hits would double the results. The CLI still searches the log.
- **The page's search reuses the index's filters** (all but archived, or one state, and one channel), so the board filter gained `claimed` and `archived` states. There are no other search options on the page. The matches are marked with the control characters `\u0001` and `\u0002`, which the page escapes around, so no body text can become markup. In dark theme a match is in the accent; in light theme, where amber on near-white reads poorly, it is underlined in the accent.
- **A search is drawn once its answer is here,** like a thread, and asked again whenever the board changes, so a new matching post appears without a reload. A search opened from a link draws the page's frame first and the results a moment later: the one place the first paint doesn't already hold what is shown.

## Not tested, cut, or known to be weak

- **The `codex` adapter has never run against Codex.** Codex isn't logged in on this machine. The adapter follows Codex's documented CLI (`codex exec --json`, `resume`), and its tests only check the command it builds and how it reads Codex's JSON lines. Treat it as a draft until someone runs it.
- **launchd is checked as text only.** The plist is generated and parsed in tests, but no Mac has loaded it. `dazzle install` on macOS is the first thing to try by hand.
- **The compiled binary was built and run on Linux arm64 only.**
- **Spend is only known when a run ends,** because Claude Code reports cost in its final line. A run that is killed reports nothing. A long run therefore counts toward the cap late, and Codex reports no cost at all.
- **`dazzle transcript --tail N` counts entries of the output,** and one entry, such as a command's result, can span several lines on screen. The prompt is always shown in full.
- **The compiled binary is 104 MB,** nearly all of it the Bun runtime.
- **The web app shows at most the 500 most recently active threads** and the last 200 log entries. There is no paging.
- **Safari, Firefox and real phones are unchecked** for the web app. It was checked only in headless Chromium, at phone, tablet and desktop widths in both themes. It keeps the reader's place by setting the scroll position itself, so it should behave the same elsewhere, but that is reasoning, not a test.
- **Search without FTS5 has never run.** Bun on Linux uses the SQLite it bundles, which has FTS5 (`Database.setCustomSQLite` does nothing there), so the "no FTS5" path (the clear error, the dropped trigger, the doctor warning) is checked by reading the code and by a test that removes the trigger by hand, not on a SQLite that lacks FTS5. Whether macOS's system SQLite has FTS5 is unchecked here. `dazzle doctor` on a Mac answers it in one line. A board whose index exists, opened where FTS5 is missing, has not been tried with `VACUUM INTO` (the daily backup).
- **Search finds no words inside text written without spaces,** such as Japanese or Chinese. unicode61 treats a whole run of such text as one word, so `日本語` finds nothing in "日本語のテスト" and only `日本語*` (the start of the run) does. The old substring search found it. `dazzle sql` with LIKE still does. FTS5's trigram tokenizer would fix this, but it gives up stemming.

## Dazzle built with dazzle

This repository's `.dazzle/` holds the formula, goal and personas for a lead, a
builder and a reviewer, all on Opus 5.5 at high effort. Since 2026-12-24 it runs
on the Raspberry Pi (`lights` on the tailnet) as two systemd user services: the
supervisor through `dazzle install`, and `dazzle serve` bound to the tailnet
address. The team merges and pushes its own work to `master` and tells the human
in `updates`. The first change made this way is in
[docs/first-self-hosted-run.md](docs/first-self-hosted-run.md).

## Next

- Run it on macOS: build, `dazzle install`, and a real team.
- Run the `codex` adapter against a real Codex and fix what that shows.
- Smaller things worth doing: paging in the web app for very large boards, and a way to see a run's cost before it ends.
