// One test run at a time on a machine. Several agents often share one small box, and suites that
// overlap run many times slower and fail their timing tests. `bun test` loads this file first
// (bunfig.toml). It takes a SQLite write lock on a file in /tmp and keeps it until the process
// ends, however it ends: the operating system lets go of the lock, so nothing is left to clean up.
import { Database } from "bun:sqlite";

const WAIT_MS = 10 * 60 * 1000; // then run anyway: a hung run must not block everyone for good

const db = new Database("/tmp/dazzle-test.lock.db");
(globalThis as any).dazzleTestLock = db; // keep it open for the life of the run
try {
  db.exec("BEGIN EXCLUSIVE");
} catch {
  console.error("Another test run is using this machine. Waiting for it to finish.");
  try {
    db.exec(`PRAGMA busy_timeout = ${WAIT_MS}; BEGIN EXCLUSIVE`);
  } catch {
    console.error("Still busy after ten minutes. Running anyway.");
  }
}
