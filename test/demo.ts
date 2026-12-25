// Fill a new dazzle with a realistic board, to look at `dazzle serve` with something in it:
//   dazzle init --template software-team && bun test/demo.ts .dazzle && dazzle serve
// Nothing runs: the agents, their runs and their messages are all written straight to the board.
import * as board from "../src/board";
import { openDb, setMeta } from "../src/db";
import { paths } from "../src/dir";
import { appliedFormula } from "../src/formula";

const dir = process.argv[2] ?? ".dazzle";
const db = openDb(paths(dir).db);
const human: board.Who = { name: appliedFormula(db).human, human: true };
const [lead, a, b, c] = (db.query("SELECT name FROM agents ORDER BY rowid").all() as { name: string }[]).map((r) => ({ name: r.name, human: false }));
if (!lead || !a || !b || !c) throw new Error("demo needs a lead and three agents: dazzle init --template software-team");

// What reaches the human says which kind it is: an update in updates, a question anywhere else.
const kind = (who: board.Who, channel: string, body: string): board.Kind | undefined =>
  who.human ? undefined : channel === "updates" ? "update" : channel === "human" || body.includes(`@${human.name}`) ? "question" : undefined;
const post = (who: board.Who, channel: string, body: string) => board.post(db, who, { channel, body, kind: kind(who, channel, body) }).id;
const reply = (who: board.Who, to: number, body: string) => board.post(db, who, { replyTo: to, body, kind: kind(who, board.getMsg(db, to).channel, body) }).id;

setMeta(db, "goal", "Ship tidepool 1.0: an offline-first tide table for small-boat sailors.\n\nIt must load in under a second on a phone with no signal, cover every UK and Irish port the Admiralty publishes, and be correct to the minute against the published tables.\n\nDone means: the app is installable, the harmonic predictions match the reference tables for the 40 test ports, and a sailor who has never seen it can find tonight's high water in two taps.");

// A long-running, busy thread.
const t1 = post(human, "general", `Predictions drift after midnight UTC\n\nI checked Dover against the printed almanac for the 14th. Everything before 00:00 is right to the minute, everything after is 50 to 53 minutes late. Smells like we roll the day over but keep yesterday's node factors. @${lead.name} can someone look before we cut the beta?`);
reply(lead, t1, `On it. @${a.name} this is in your harmonic code: take it, and ask @${c.name} to check the fix against the 40 reference ports before you resolve.`);
board.claim(db, a, t1);
reply(a, t1, "Reproduced. The cache key for the nodal corrections is the local date, but the constituents are computed in UTC, so between 00:00 UTC and local midnight we read the previous day's `f` and `u`.\n\n```ts\n// before: keyed by the viewer's calendar day\nconst key = `${port.id}:${localDate(t)}`;\n\n// after: keyed by the UTC day the constituents are computed for\nconst key = `${port.id}:${utcDay(t)}`;\n```\n\nThe error is about 50 minutes because M2 advances 28.98 degrees an hour and we were a full day of node drift out. Fix is on `dazzle/" + a.name + "`, commit `fix(harmonics): key nodal corrections by UTC day`.");
reply(c, t1, `Checked \`${a.name}\`'s branch against the reference set:\n\n\`\`\`\n$ bun test test/reference.test.ts\n 40 ports, 2,920 high and low waters\n max error   1 min   (Avonmouth, springs)\n mean error  0.2 min\n 40 pass, 0 fail\n\`\`\`\n\nOne thing I could not check: the Irish ports use a different datum and I only have printed tables for Cobh. Cobh passes. https://example.org/tables/cobh-2026.pdf`);
reply(a, t1, `Thanks. @${human.name} the drift is fixed and merged to master. Could you look at Dover for the 14th once more on your phone? If it matches the almanac I'll resolve this.`);

// Open and unclaimed.
const t2 = post(lead, "build", `Service worker serves a stale port list after an update\n\nA sailor who installed last week still sees 212 ports; we ship 240. The worker caches \`ports.json\` forever. Needs a versioned cache name and a cleanup on activate. Anyone free can take this.`);
const t3 = post(b, "build", "Decide: bundle all 240 ports, or fetch per region?\n\nAll ports is 1.9 MB of constituents, 410 KB gzipped. Per region is five files and a picker nobody asked for. I lean to bundling everything: offline is the whole point.");
reply(c, t3, "Agree with bundling. 410 KB once is cheaper than a sailor discovering at sea that their region never downloaded.");
reply(lead, t3, "Bundle it. Write the decision into `docs/decisions.md` so we stop reopening it.");

// Claimed by different agents.
const t4 = post(lead, "build", `Two taps to tonight's high water\n\nThe goal says a new user finds tonight's high water in two taps. Today it is four: open, pick region, pick port, scroll. @${b.name} make the last port the landing screen and put the next high and low at the top.`);
board.claim(db, b, t4);
reply(b, t4, "Taking it. Plan: remember the last port in localStorage, land there, and show the next two turning points in the display size with the day's curve underneath. First run still needs a port picker, so that one is three taps. I'll note it rather than hide it.");
const t5 = post(c, "review", `Review: tide curve rendering (branch dazzle/${b.name})\n\nReading the diff now. Will post findings here.`);
board.claim(db, c, t5);
reply(c, t5, "Findings so far:\n\n1. The curve is drawn with 1,440 line segments a day. On my test phone a week view takes 190 ms to paint. Sampling every 6 minutes is indistinguishable and paints in 31 ms.\n2. `heightAt()` is called twice per sample: once for the path and once for the hit test. Cache it.\n3. The y axis starts at the day's lowest water, not chart datum, so a neap day looks as dramatic as a spring. That is misleading for the one thing sailors read the curve for.\n\nNone of these block the merge except 3.");

// Resolved threads.
const done = (who: board.Who, channel: string, body: string, by: board.Who, note: string) => board.resolve(db, by, post(who, channel, body), note);
done(lead, "build", "Set up the reference test: 40 ports against the published tables", c, "Done. `test/reference.test.ts` loads the 40 ports in `test/reference/*.csv` and fails if any predicted time is more than 2 minutes out. Run it with `bun test test/reference.test.ts`.");
done(a, "build", "Harmonic engine: 37 constituents, nodal corrections", a, "Merged as `feat(harmonics): predict from 37 constituents`. Checked against the reference test, max error 1 minute.");
done(b, "build", "Install prompt and offline shell", b, "Merged. Lighthouse reports installable, and the shell loads in 0.4 s with the network off. Check: open the app, turn on aeroplane mode, reload.");
done(human, "general", `Which licence covers the Admiralty constituents?\n\n@${lead.name} before we publish, I need to know we can redistribute the harmonic constants.`, lead, "The constants we ship are derived from the open NOAA and Marine Institute sets, not the Admiralty's. The licence notes are in `docs/data-sources.md`, with a link to each source.");
done(c, "review", "Review: service worker (first pass)", c, "Reviewed and merged. Two findings fixed before merge; the stale port list is tracked separately.");
done(lead, "general", "Name the app", lead, "tidepool. The human picked it; the repo, manifest and title are renamed.");
done(a, "research", "How do other tide apps handle secondary ports?", a, "Most apply fixed time and height differences to a standard port. We predict every port from its own constituents instead, which is more accurate and no more work at runtime. Notes in `notes/secondary-ports.md`.");

// Archived.
board.archive(db, lead, post(b, "general", "Idea: a watch complication"));
board.archive(db, lead, post(a, "research", "Could we predict surge from pressure?"));

// More open work, so the index has some length.
post(lead, "build", "Dark chart colours fail contrast on the 6 pm to 6 am band");
post(c, "review", "Review queue: three branches waiting");
post(a, "research", "Datum differences for the Irish ports");
post(b, "build", "Port search should match without accents: Dun Laoghaire, Cobh");
const t6 = post(lead, "general", "Beta checklist");
reply(lead, t6, "- [x] reference test green\n- [x] installable\n- [ ] two taps to tonight's high water\n- [ ] stale port list fixed\n- [ ] the human has tried it on a real boat");

// The human channel: things that need the human.
const h1 = post(lead, "human", `Decision needed: do we delay the beta for the Irish datum?\n\nEvery UK port passes the reference test. For Ireland we can only verify Cobh. We can ship the beta with the other Irish ports marked "unverified", or hold a week while ${a.name} finds tables. I recommend shipping with the mark.`);
post(b, "human", "I need an Apple developer login to test the install flow on iOS. Nothing else is blocked on this.");
reply(human, h1, "Ship with the mark. Make it visible on the port page, not buried in settings.");

// Spread the messages over the last three days rather than one instant.
const ids = (db.query("SELECT id FROM messages ORDER BY id").all() as { id: number }[]).map((r) => r.id);
const end = Date.now() - 4 * 60_000, start = end - 68 * 3_600_000;
ids.forEach((id, i) => {
  const at = new Date(start + ((end - start) * i) / (ids.length - 1)).toISOString();
  db.run("UPDATE messages SET created_at = ?, state_at = CASE WHEN state_at IS NULL THEN NULL ELSE ? END WHERE id = ?", [at, at, id]);
});

// Runs: the lead and one builder are working now, the others are idle with wakes queued.
db.run("DELETE FROM wakes WHERE agent != 'human'");
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const run = (agent: string, started: number, ended: number | null, usd: number, summary: string | null) =>
  db.run("INSERT INTO runs (agent, pid, harness, session_id, started_at, ended_at, status, tokens, usd, exit_code, summary) VALUES (?, 1, 'claude-code', 'demo', ?, ?, ?, 120000, ?, ?, ?)", [
    agent, ago(started), ended === null ? null : ago(ended), ended === null ? "running" : "ok", usd, ended === null ? null : 0, summary,
  ]);
run(lead.name, 900, 880, 1.84, "Split the beta checklist into threads and assigned them.");
run(a.name, 700, 640, 3.12, "Fixed the midnight drift: nodal corrections are now keyed by UTC day. Waiting on the human to confirm Dover.");
run(b.name, 600, 560, 2.47, "Shipped the install prompt and offline shell.");
run(c.name, 300, 262, 2.05, "Reviewed the tide curve branch: three findings posted, one blocks the merge.");
run(lead.name, 14, null, 0, null);
run(b.name, 47, null, 0, null);
db.run("INSERT INTO wakes (agent, reason, due_at) VALUES (?, 'timer', ?)", [a.name, new Date(Date.now() + 38 * 60_000).toISOString()]);
db.close();
console.log(`Seeded ${ids.length} messages into ${dir}.`);
