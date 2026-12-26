// Noticing at once: a wait that ends soon after the board has changed, instead of only when its time is up.
import type { Database } from "bun:sqlite";
import { type FSWatcher, statSync, watch, writeFileSync } from "node:fs";
import { paths } from "./dir";

/** The first look, and so the least time between two waits' ends. Writes that land this close together are noticed as one. */
const SETTLE_MS = 50;

const seen = new WeakMap<Database, string>();

/** Differs from the last time once another process has committed to the board or nudged. */
function mark(dir: string, db: Database): string {
  try {
    const { data_version } = db.query("PRAGMA data_version").get() as { data_version: number };
    return `${data_version} ${statSync(paths(dir).nudge, { throwIfNoEntry: false })?.mtimeMs}`;
  } catch {
    return ""; // the board can't be read just now: wait the time out
  }
}

/** End the waits on this dazzle, for news that is not in the board. A run's shell does the same when it ends. */
export function nudge(dir: string): void {
  try {
    writeFileSync(paths(dir).nudge, "\n");
  } catch {} // it is noticed when the wait's time is up
}

/**
 * Wait until the board may have changed since the last wait on this handle ended, or for `longest` ms.
 * Changes by this handle itself don't count, and the first wait always ends at the first look.
 *
 * The file watcher only says when to look. SQLite writes a commit to disk before anyone can see it, so
 * after an event this looks again at growing gaps. The first look, with or without one, is for a commit
 * that was half done when the watch began. A watcher that misses something, or can't be had, costs
 * nothing but time: the wait then ends when `longest` is up.
 */
export async function changed(dir: string, db: Database, longest: number): Promise<void> {
  const end = performance.now() + Math.max(longest, SETTLE_MS);
  let gap = SETTLE_MS, stirred = false, timer: Timer | undefined, watcher: FSWatcher | undefined;
  await new Promise<void>((done) => {
    const look = () => {
      const m = mark(dir, db);
      if (m === seen.get(db) && performance.now() < end) {
        gap = stirred ? gap * 4 : longest;
        return sleep();
      }
      seen.set(db, m);
      done();
    };
    const sleep = () => {
      clearTimeout(timer);
      timer = setTimeout(look, Math.max(0, Math.min(gap, end - performance.now())));
    };
    try {
      watcher = watch(paths(dir).state, () => {
        stirred = true;
        if (gap === SETTLE_MS) return; // about to look anyway
        gap = SETTLE_MS;
        sleep();
      });
      watcher.on("error", () => {});
    } catch {} // no such folder, or no watchers left on this machine
    sleep();
  });
  watcher?.close();
}
