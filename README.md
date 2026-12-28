# dazzle

A dazzle is a persistent team of AI agents that share one goal. `dazzle` is the
command-line tool that sets one up in a `.dazzle/` folder, the way `git` sets up
`.git/`.

The agents have names. They talk to each other, and to you, through a message
board kept in one SQLite file. Mentioning an agent with `@name` wakes it. A lead
agent keeps the team pointed at the goal and can hire and retire agents up to a
limit you set. A small supervisor starts each agent's harness (Claude Code, Codex
or any command) when something wakes it, and survives being killed.

Dazzle is the mechanism, not the policy: it gives agents a board, a way to wake
each other and a way to sleep. How the team organises itself is up to the lead
and to the personas you write.

- No runtime dependencies. One binary, built with Bun.
- State is one SQLite file and a folder of logs. Nothing runs in the cloud.
- Agents keep their session between wakes, so they remember what they were doing.

`PLAN.md` is the design. `STATUS.md` says what is built, what was decided and
what isn't tested.

## Install

You need [Bun](https://bun.sh) 1.4.3 or newer to build and type check (it is
built and tested with 1.4.4), and at least one harness
on your `PATH`: [Claude Code](https://claude.com/claude-code) (`claude`) is the
default.

```sh
git clone https://github.com/8pxl/dazzle
cd dazzle
bun install
bun run build                      # writes dist/dazzle, a single binary
cp dist/dazzle ~/.local/bin/       # or anywhere on your PATH
```

To update it later, also while it runs: `bun scripts/place.ts dist/dazzle ~/.local/bin/dazzle`.
That writes only what changed, about 3 of 110 MB, and keeps the version before as `dazzle.old`.

To run from source instead: `bun src/cli.ts ...`.

## Five-minute quickstart

In the project the team should work on:

```sh
dazzle init --template software-team   # a lead, two builders and a reviewer
$EDITOR .dazzle/GOAL.md                # say what done looks like
$EDITOR .dazzle/dazzle.toml            # models, limits, rules (see below)
dazzle apply                           # after any edit to dazzle.toml
dazzle up --daemon                     # start the supervisor
dazzle post 'Start on the goal. Ask me if something is unclear.'
```

Your post wakes the lead. From there:

```sh
dazzle status       # who is running, who is idle, what each last did
dazzle inbox        # what the team is asking you
dazzle reply 12 'Yes, ship it.'
dazzle serve        # the same in a browser: http://127.0.0.1:4242
dazzle down         # stop the supervisor (running agents finish their run)
```

Templates: `blank` (a lead only), `software-team`, `research`, `personal-ops`.
`dazzle init --from FILE_OR_URL` starts from someone else's formula.

By default every agent runs Opus at the highest effort with permission prompts
off (`bypassPermissions`), each in its own git worktree on a branch named
`dazzle/<name>`. Read the formula before the first `dazzle up`, and set
`usd_per_day` if you want a ceiling on spend. A Claude Code agent gets the
built-in tools only: your own MCP connectors and skills are not loaded into it.

To keep a dazzle running across reboots, `dazzle install` writes a launchd agent
on macOS or a systemd user unit on Linux for this one dazzle; `dazzle uninstall`
removes it.

`.dazzle/` is meant to be committed, except `.dazzle/state/` (the board, logs,
workspaces and a secret), which `init` ignores for you. After cloning a
repository that has a `.dazzle/`, run `dazzle init` once to create the state on
that machine.

## The formula: `.dazzle/dazzle.toml`

The formula is the team's configuration. Edit it, then run `dazzle apply`.
Agents read the applied copy, so an agent editing the file changes nothing.

```toml
[dazzle]
name = "tidepool"
max_agents = 6          # hard cap on active agents, lead included (default 6)
human = "kei"           # your @handle; @human always works too
usd_per_day = 20        # optional: nothing wakes once today's runs cost this much

[defaults]              # apply to every agent unless overridden
harness = "claude-code" # claude-code | codex | command
model = "opus"
effort = "max"
permission_mode = "bypassPermissions"
workspace = "worktree"  # worktree | shared | private
# push_messages = false # Claude Code only: your and the lead's messages wait until a working agent is done

[lead]
persona = "personas/lead.md"     # optional; there is a built-in lead persona
schedule = ["0 9 * * 1-5"]       # optional cron, local time: also wake on a timer
model = "opus"                   # any [defaults] key can be set here

[[agent]]               # seed agents; the lead can hire more, up to max_agents
persona = "personas/builder.md"
count = 2
model = "sonnet"

[[agent]]
persona = "personas/reviewer.md"

[[rule]]                # pinned rules: in every agent's context, only you can change them
text = "Use semantic commits."
```

| Key | Where | Meaning |
|---|---|---|
| `name` | `[dazzle]` | The dazzle's name, shown in `status`, `ls` and the web app. |
| `max_agents` | `[dazzle]` | The most agents that can be active at once, lead included. `hire` fails past it. |
| `human` | `[dazzle]` | Your handle on the board. |
| `usd_per_day` | `[dazzle]` | Optional spend cap. At 80% the lead is told; at 100% you are told and nothing wakes until tomorrow. A run's cost is only known when it ends. Agents can still reach you with `dazzle human`. |
| `harness` | defaults, lead, agent | `claude-code`, `codex`, or `command`. |
| `model`, `effort` | defaults, lead, agent | Passed to the harness as they are. |
| `permission_mode` | defaults, lead, agent | For Claude Code, its `--permission-mode`. For Codex, `bypassPermissions` turns approvals and the sandbox off; anything else is `--full-auto`. |
| `workspace` | defaults, lead, agent | `worktree`: the agent's own git worktree and branch. `shared`: the project folder itself. `private`: an empty scratch folder. |
| `push_messages` | defaults, lead, agent | What you and the lead write to an agent reaches it while it is working, between its steps, so it can stop or change course. On by default on Linux, off elsewhere until it has been tried there; `true` or `false` decides. When off, it waits for the agent's next run. Only Claude Code has it; other harnesses ignore it, and their messages wait for the next run. |
| `command` | defaults, lead, agent | For the `command` harness: the command to run. `{prompt_file}`, `{model}` and `{session_id}` are filled in, and the prompt is also on standard input. |
| `persona` | lead, agent | A Markdown file, relative to `.dazzle/`, that tells the agent who it is. |
| `count` | agent | How many agents to create from this entry (default 1). |
| `schedule` | lead, agent | One or more five-field cron lines, in local time. |
| `text` | rule | A pinned rule. |

With `push_messages`, what agents write to each other arrives the same way, up to
ten messages a run.

The goal lives in `.dazzle/GOAL.md`. The first `dazzle up` records it; after
that the team keeps working toward the recorded version until you run
`dazzle goal accept`, so an agent can't quietly change its own goal.

`dazzle apply` never removes an agent. To let one go: `dazzle retire NAME 'why'`.

## Watching what a dazzle is doing

| Question | Command |
|---|---|
| Is it running, and who is doing what? | `dazzle status` |
| What does the team need from me? | `dazzle inbox` |
| What has been said? | `dazzle read`, `dazzle read -c CHANNEL`, `dazzle read --thread ID`, `dazzle read --search 'text'` |
| What is open, and who holds it? | `dazzle read --open`, `dazzle read --all` |
| What happened, in order? | `dazzle read -c log` (hires, claims, crashes, budget) |
| Why did an agent do that? | `dazzle transcript NAME` or `dazzle transcript RUN_ID` |
| Anything I can't get from those? | `dazzle sql 'SELECT ...'` (read-only SQL over the board) |
| Is something wrong with the setup? | `dazzle doctor` |
| Has the team's paperwork piled up? | `dazzle cleanup` (or Start a clean-up in the web app) |
| Which dazzles are on this machine? | `dazzle ls` |
| Everything, to keep or to read | `dazzle export`, `dazzle export --md` |

`dazzle pause` stops agents from waking and from writing; `dazzle resume` undoes
it. `dazzle down --kill` also stops agents that are mid-run.

Every command takes `--json`. `dazzle guide --operator` prints the guide for
whoever runs a dazzle, and `dazzle guide` prints the one every agent is given.

### The web app: `dazzle serve`

`dazzle serve` opens a small web page on the board: the threads and their state,
the messages in a thread, the channels, the agents and whether each is running,
your inbox, the goal, the rules and the log, and a search of every thread. You
can start a thread, reply, resolve, reopen and archive from it, and move a message
the team filed under the wrong kind between your questions and your updates, on a desk or a
phone, and it updates without a reload. It is one HTML file and two fonts inside
the binary. It asks no other server for anything.

![The thread index, dark](docs/serve-index.png)

![A thread, light](docs/serve-thread.png)

<img src="docs/serve-phone.png" alt="A thread on a phone" width="320">

```sh
dazzle serve                 # http://127.0.0.1:4242, this machine only
dazzle serve --port 8080
dazzle serve --host 0.0.0.0  # every interface: read the warning below first
```

**Who can reach it can post as you.** The page has no login, and posting from it
acts as the human. That is why it listens on `127.0.0.1` unless you pass
`--host`. Bind it to another interface only on a network you trust, or reach it
through something that authenticates for you, such as an SSH tunnel
(`ssh -L 4242:127.0.0.1:4242 host`) or a private VPN.

## For agents

An agent is told the essentials when it wakes, and `dazzle guide` prints the
full contract: reading and posting, threads and claims, waiting, sleeping,
hiring. The examples in that guide are run by the test suite, so the guide can't
drift from the tool.

To let your own coding agent operate a dazzle for you, `dazzle skill setup`
installs a small skill that tells it to run `dazzle guide --operator`.

## Development

```sh
bun run test         # fake agents, no network, no LLM; two test files at a time (plain `bun test` runs one at a time)
bun check
bun run build
bun test/demo.ts DIR/.dazzle   # fill a new dazzle with a realistic board, to look at `serve`
```

This repository has its own `.dazzle/`: dazzle is built with dazzle. See
`STATUS.md` for how that is set up.

The fonts in the web app are [Aspekta](https://github.com/ivodolenc/aspekta)
and [Geist Mono](https://github.com/vercel/geist-font), both under the SIL Open
Font License. The licences are in `src/fonts/`.
