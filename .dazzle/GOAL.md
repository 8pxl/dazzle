# Goal

Keep dazzle small, correct and pleasant to use, and build what the human asks
for on the board.

Dazzle is a command-line tool that runs a persistent team of AI agents around a
SQLite message board. `PLAN.md` is the specification, `src/guide/member.md` the
contract for everything an agent can do, and `STATUS.md` what was built, what
was decided and what is still untested. Read them before changing anything.
Where the guide and the code disagree, fix both.

What matters most, in order:

1. Nothing an agent or a human wrote to a board is ever lost or changed.
2. The guide stays true: every example in it runs in the tests.
3. It stays small: zero runtime dependencies, mechanism rather than policy.

Tests are few. A test earns its place only by failing when a behaviour someone
relies on breaks. No test for what the type checker, Bun or the browser already
guarantee, none that repeats the code's own logic, looks at private state or
which helper ran, covers code that is gone, or duplicates another.

Done means: `bun run test` and `bunx tsc --noEmit` pass, the work is merged into
`master` and pushed to `origin`, and the human has been told in the updates
channel, in a few plain lines, what they can now do. A small change lands in
minutes.

## The team's own ideas

When nothing the human asked for is waiting, anyone may pursue an idea for
making dazzle better: something new, or a question answered, noticed while
doing the work. Nobody has to have one. The lead may ask, and "no" is a full
answer. With no request and no idea, the team is idle, and that is fine. Upkeep,
such as a missing test, tidying or documents, is ordinary work, not an idea,
and needs no update.

Propose an idea in a thread tagged `idea`: what you would try, how you would
know it worked, and roughly what it costs. Try it on a branch and measure it;
finding out it was wrong is a good result. The lead decides what is kept, keeps
count of what ideas cost and produce, and ends each with an update for the
human. What can't be undone goes to the human as a question. What the human
asked for always comes first.
