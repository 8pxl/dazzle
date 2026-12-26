// Opening board.db: pragmas, forward-only migrations, the search index, and the read-only handle for `dazzle sql`.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const MIGRATIONS = [
  `
  PRAGMA journal_mode = WAL;
  CREATE TABLE agents (
    name TEXT PRIMARY KEY,
    role TEXT NOT NULL DEFAULT 'member',        -- lead | member
    persona_path TEXT,                          -- where the persona came from
    harness TEXT, model TEXT,                   -- overrides; NULL means the formula's default
    status TEXT NOT NULL DEFAULT 'active',      -- active | retired
    hired_by TEXT NOT NULL,                     -- 'formula' for seed agents, else who ran hire
    created_at TEXT NOT NULL, retired_at TEXT
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id INTEGER NOT NULL,                 -- id of the thread's first message
    channel TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL,
    reply_to INTEGER,
    kind TEXT NOT NULL DEFAULT 'post',          -- post | system
    mentions TEXT NOT NULL DEFAULT '[]',        -- JSON array of names
    run_id INTEGER, created_at TEXT NOT NULL,
    -- thread state, set on a thread's first message only
    state TEXT,                                 -- open | claimed | resolved | archived
    claimed_by TEXT, state_by TEXT, state_at TEXT,
    prev_state TEXT                             -- the state before archiving, for --undo
  );
  CREATE INDEX messages_thread ON messages(thread_id);
  CREATE INDEX messages_channel ON messages(channel, id);
  CREATE TABLE wakes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent TEXT NOT NULL,
    reason TEXT NOT NULL,                       -- mention | reply | human | schedule | timer | system
    source_msg INTEGER, due_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',     -- pending | taken
    run_id INTEGER
  );
  CREATE INDEX wakes_pending ON wakes(status, agent);
  CREATE TABLE runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent TEXT NOT NULL, pid INTEGER, harness TEXT, session_id TEXT,
    started_at TEXT NOT NULL, ended_at TEXT,
    status TEXT NOT NULL DEFAULT 'running',     -- running | ok | crashed | killed
    tokens INTEGER, usd REAL, exit_code INTEGER, summary TEXT,
    slept_at TEXT,                              -- when the agent called dazzle sleep
    fresh INTEGER NOT NULL DEFAULT 0            -- 1: the next run must not resume this session
  );
  CREATE INDEX runs_agent ON runs(agent, id);
  CREATE TABLE cursors (
    agent TEXT NOT NULL, channel TEXT NOT NULL, last_id INTEGER NOT NULL,
    PRIMARY KEY (agent, channel)
  );
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  `,
  // Tags label a thread, so they sit beside messages rather than in them: adding one changes no message.
  `
  CREATE TABLE tags (
    thread_id INTEGER NOT NULL,                 -- id of the thread's first message
    tag TEXT NOT NULL,
    PRIMARY KEY (thread_id, tag)
  ) WITHOUT ROWID;
  CREATE INDEX tags_tag ON tags(tag);
  `,
  // What a message for the human is, said by its sender: question | update. Older messages are given
  // one below. (No SQL comment here: SQLite copies an added column's text into the schema.)
  `ALTER TABLE messages ADD COLUMN for_human TEXT`,
  // How full the run's session was at its last turn, in tokens, and the reason given when someone else
  // asked for the agent's next run to start in a new session. (No SQL comments: SQLite keeps them in the schema.)
  `ALTER TABLE runs ADD COLUMN context INTEGER; ALTER TABLE runs ADD COLUMN fresh_reason TEXT`,
  // Messages for the human from before kinds were stored get the kind their place gave them: in
  // `updates` an update, in `human` or mentioning the human a question. The human's own posts carry none.
  `UPDATE messages SET for_human = CASE WHEN channel = 'updates' THEN 'update' ELSE 'question' END
   WHERE for_human IS NULL AND author != coalesce((SELECT json_extract(value, '$.human') FROM meta WHERE key = 'formula'), 'human')
     AND (channel IN ('human', 'updates') OR EXISTS (SELECT 1 FROM json_each(mentions) WHERE value = 'human'))`,
  // Indexes that keep a long board's threads by state, messages for the human, running runs, and each
  // agent's run count and cost from being found by reading every row.
  `CREATE INDEX messages_state ON messages(state, channel) WHERE state IS NOT NULL;
   CREATE INDEX messages_for_human ON messages(for_human, id, thread_id) WHERE for_human IS NOT NULL;
   CREATE INDEX runs_running ON runs(status, agent) WHERE status = 'running';
   DROP INDEX runs_agent;
   CREATE INDEX runs_agent ON runs(agent, id, usd)`,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

// How long a command waits for another process to finish writing before it gives up with "database
// is locked". Every write is a short transaction, but on a busy machine (a deploy building while
// tests and agents run) one can be held up for seconds, and 5 seconds once made a human's post fail.
// Waiting is always better than losing a post, so the wait is long.
const BUSY_MS = 30_000;

// Every board this process has opened is closed as it exits, however it ends. Bun (since 1.4.0) flushes
// a database still open at exit to disk and empties its WAL, holding the write lock meanwhile, even
// when all this process did was read (oven-sh/bun#49734). Closed first, it leaves that to SQLite, which
// moves the WAL into the board every 1000 pages and when the last process closes it. Each write is
// synced once instead, as it is made (synchronous = FULL), so a post is on disk before anyone is told so.
const opened = new Set<Database>();
process.on("exit", () => {
  for (const db of opened) {
    try {
      db.close(); // closing twice is harmless
    } catch {} // what was written is already safe, and the command's own error matters more
  }
});

export function openDb(path: string, opts: { readonly?: boolean } = {}): Database {
  if (opts.readonly) {
    const db = new Database(path, { readonly: true });
    opened.add(db);
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}; PRAGMA query_only = 1`);
    return db;
  }
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  opened.add(db);
  db.exec(`PRAGMA busy_timeout = ${BUSY_MS}; PRAGMA synchronous = FULL`);
  const version = () => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  for (let i = version(); i < MIGRATIONS.length; i = version()) {
    // The first migration sets WAL, which can't be done inside a transaction. Later ones run under the
    // write lock and look at the version again, since another process may have upgraded the board meanwhile.
    if (i === 0) db.exec(`${MIGRATIONS[0]!}; PRAGMA user_version = 1`);
    else db.transaction(() => version() === i && db.exec(`${MIGRATIONS[i]!}; PRAGMA user_version = ${i + 1}`)).immediate();
  }
  ensureIndex(db);
  return db;
}

/** Whether this SQLite has FTS5. Bun's own SQLite does; on macOS Bun uses the system's. */
export function hasFts5(db: Database): boolean {
  try {
    db.query("SELECT fts5(NULL)").get();
    return true;
  } catch {
    return false;
  }
}

// The full-text index over message bodies. It holds only words derived from `messages`, which it
// reads its text from (an external-content table), so it can be dropped and rebuilt at any time.
// Bodies are never changed or deleted, so one trigger on insert keeps it in step.
const INDEX = `
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(body, content = 'messages', content_rowid = 'id', tokenize = 'porter unicode61');
  CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, body) VALUES (new.id, new.body);
  END;
  INSERT INTO messages_fts (messages_fts) VALUES ('rebuild');
`;

/**
 * Create the index and index every existing message, once. It isn't a numbered migration because a
 * board must still open where SQLite lacks FTS5: there the trigger is dropped so posting keeps working,
 * and back on a SQLite with FTS5 it is created again and the index rebuilt with what it missed.
 */
function ensureIndex(db: Database): void {
  const indexed = () => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'messages_fts_insert'").get();
  const fts = hasFts5(db);
  if (fts === indexed()) return;
  db.transaction(() => {
    if (fts === indexed()) return; // another process got here first
    db.exec(fts ? INDEX : "DROP TRIGGER messages_fts_insert");
  }).immediate();
}

export function getMeta(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
  return row ? row.value : null;
}

export function setMeta(db: Database, key: string, value: string | null): void {
  db.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, value]);
}
