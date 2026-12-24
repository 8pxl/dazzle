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

Done, for any piece of work, means: it is on its own branch, `bun test` and
`bunx tsc --noEmit` pass, a teammate has reviewed it, and the human has been
told in the human channel which branch to merge and how to check it. The human
merges to `master` and pushes.
