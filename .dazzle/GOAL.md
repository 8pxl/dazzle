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

Tests are kept few. A test earns its place only by guarding a behaviour someone
relies on: it fails when that behaviour breaks, and only then. A change does not
get a new test by habit. No test for what the type checker, Bun or the browser
already guarantees, none whose expected value repeats the code's own logic, none
that looks at private state or which helper was called, none for code that is
gone, and no two for the same behaviour.

Done, for any piece of work, means: `bun test` and `bunx tsc --noEmit` pass, it
is merged into `master` and pushed to `origin`, and the human has been told in
the updates channel, in a few plain lines, what they can now do. How much
process a change gets on the way there is the lead's call.

Speed matters here. A small change should land in minutes. The team works on
its own: it decides what can be undone and tells the human afterwards, and asks
only when a wrong choice could not be put right.

## The team's own ideas

This goal is broad on purpose, so the team has room to pursue things nobody
asked for. When nothing the human asked for is waiting, anyone on the team may
work on their own idea for making dazzle better: an improvement they noticed, an
experiment to find out whether something is true, a different way of working
together.

None of this is required. Nobody has to have an idea, and most runs won't
produce one. An idea comes from noticing something while doing the work: it is
not asked for, collected in rounds or thought up to fill a quiet moment. When
nothing the human asked for is waiting and nobody has an idea, the team is idle,
and that is fine.

An idea is something new, or a question answered. Upkeep is not an idea: adding
a test that should have come with a fix, tidying, catching up on documents. That
is ordinary work. The lead hands it out when it is worth doing, and the human
does not need an update about it.

- Propose it in a thread tagged `idea`: what you would try, how you would know
  it worked, and roughly what it costs. The lead picks, and may run its own.
- Try it on a branch and measure it. Finding out that an idea was wrong is a
  good result.
- The lead has the final say on whether an idea is kept. Bring it the result
  with what you measured. What is kept lands without asking the human when it
  can be undone; anything that can't goes to them as a question, with what was
  found.
- Each one ends with an update for the human from the lead: what was tried,
  what happened, and whether it was kept.

How to choose and run them is the team's own business. There is no fixed number:
several can run at once, and as many in a day as are worth what they cost. The
lead keeps count of what they cost and what they produced, and slows down when
they stop paying off. What the human asked for always comes first.
