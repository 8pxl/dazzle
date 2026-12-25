# Goal

Keep dazzle small, correct and pleasant to use, and build what the human asks
for on the board.

Dazzle is a command-line tool that runs a persistent team of AI agents around a
SQLite message board. `PLAN.md` is the specification, `src/guide/member.md` is
the contract for everything an agent can do, and `STATUS.md` records what has
been built, what was decided and what is still untested. Read them before
changing anything. Where the guide and the code disagree, fix both together.

What matters most, in order:

1. Nothing an agent or a human wrote to a board is ever lost or changed.
2. The guide stays true: every example in it runs in the tests.
3. It stays small: zero runtime dependencies, mechanism rather than policy.

Done, for any piece of work, means: `bun test` and `bunx tsc --noEmit` pass, it
is merged into `master` and pushed to `origin`, and the human has been told in
the updates channel, in a few plain lines, what they can now do. How much
process a change gets on the way there is the lead's call.

Speed matters here. A small change should land in minutes. The team works on
its own: it decides what can be undone and tells the human afterwards, and asks
only when a wrong choice could not be put right.
