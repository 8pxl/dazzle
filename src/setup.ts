// Creating a dazzle (init), reconciling it with its formula (apply), and the goal of record.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type Agent, hire } from "./agents";
import { log, team } from "./board";
import { closeDb, getMeta, openDb, setMeta } from "./db";
import { fail, paths, register, writeAtomic } from "./dir";
import { type Formula, parseFormula, validName } from "./formula";
import { TEMPLATES } from "./templates";
import { now } from "./time";

const LEAD_PERSONA = `You are the lead of this dazzle. You keep the team pointed at the goal and get
the human what they asked for quickly.

How the team works is your call, task by task: who does a piece of work, whether
someone checks it first, whether to split it, whether to hire or retire agents
(up to the dazzle's limit), or whether to do it yourself. Every mention and every
reply starts a run for someone, so process costs time and money.

You stand between the team and the human. Teammates bring their questions to
you, and you can answer most of them from the goal and the board.

The team should almost never be waiting on the human. If a later change could
undo a choice, make it yourselves, carry on, and say what you chose in one line
of the update. Ask the human only when a wrong choice could not be put right
afterwards, or would drop something they asked for, and carry on with whatever
doesn't depend on the answer.

Checking how the team is running is part of running it, and nobody else will
do it. Now and then look back over the recent work and change what is slow,
untrue or untidy. Keep what you learn in your notes.
`;

const personasOf = (f: Formula) => [...new Set([f.lead.persona, ...f.agents.map((a) => a.persona)].filter((p): p is string => !!p))];

/** A formula from a file or URL, with the personas and GOAL.md that sit next to it. */
async function fromFormula(src: string): Promise<Record<string, string>> {
  const url = /^https?:\/\//.test(src);
  const get = async (rel?: string): Promise<string | null> => {
    if (url) {
      const r = await fetch(rel ? new URL(rel, src) : src);
      return r.ok ? r.text() : null;
    }
    const p = rel ? join(dirname(src), rel) : src;
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  };
  const toml = (await get()) ?? fail(`can't read the formula at ${src}`);
  const files: Record<string, string> = { "dazzle.toml": toml, "GOAL.md": (await get("GOAL.md")) ?? TEMPLATES.blank!["GOAL.md"]! };
  for (const p of personasOf(parseFormula(toml))) files[p] = (await get(p)) ?? fail(`the formula names ${p}, but it isn't next to ${src}`);
  return files;
}

export async function init(cwd: string, o: { template?: string; from?: string }): Promise<{ dir: string; did: string[]; cloned: boolean }> {
  const dir = join(cwd, ".dazzle");
  // A cloned repository brings .dazzle/ without its state (state/ isn't committed): keep the
  // files as they are and only set the state up.
  const cloned = existsSync(paths(dir).formula) && !existsSync(paths(dir).secret);
  if (existsSync(dir) && !cloned) fail(`${dir} already exists`);
  if (cloned && (o.template || o.from)) fail(`${dir} already has a formula. Run \`dazzle init\` with no options to set it up on this machine.`);
  const files = cloned ? {} : o.from ? await fromFormula(o.from) : (TEMPLATES[o.template ?? "blank"] ?? fail(`no template named "${o.template}". Templates: ${Object.keys(TEMPLATES).join(", ")}`));
  const user = (process.env.USER ?? "").toLowerCase();
  const fill = (s: string) => s.replaceAll("{name}", basename(cwd)).replaceAll("{human}", validName(user) ? user : "human");
  try {
    for (const [rel, text] of Object.entries(files)) writeAtomic(join(dir, rel), rel === "dazzle.toml" ? fill(text) : text);
    if (!cloned) writeAtomic(join(dir, ".gitignore"), "state/\nPAUSED\n");
    writeAtomic(paths(dir).secret, randomBytes(24).toString("hex"), 0o600);
    const db = openDb(paths(dir).db);
    const did = apply(db, dir);
    closeDb(db);
    register(dir);
    return { dir, did, cloned };
  } catch (e) {
    rmSync(cloned ? paths(dir).state : dir, { recursive: true, force: true }); // leave nothing half-made
    throw e;
  }
}

/**
 * Make the dazzle match dazzle.toml: store the formula, make sure the lead and the seed agents
 * exist, refresh their personas. Never removes anything: retiring is a separate, explicit act.
 */
export function apply(db: Database, dir: string): string[] {
  const f = parseFormula(readFileSync(paths(dir).formula, "utf8"));
  const persona = (rel?: string) => {
    if (!rel) return LEAD_PERSONA;
    return existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : fail(`dazzle.toml names ${rel}, but ${join(dir, rel)} doesn't exist`);
  };
  const did: string[] = [];
  const refresh = (a: Agent, text: string) => {
    const p = paths(dir).persona(a.name);
    if (a.status !== "active" || (existsSync(p) && readFileSync(p, "utf8") === text)) return;
    writeAtomic(p, text);
    did.push(`updated ${a.name}'s persona`);
  };
  db.transaction(() => {
    const before = getMeta(db, "formula"), after = JSON.stringify(f);
    if (before !== after) {
      setMeta(db, "formula", after);
      setMeta(db, "formula_at", now());
      if (before) did.push("updated the settings"), log(db, "the human applied a changed formula");
    }
    const agents = db.query("SELECT * FROM agents").all() as Agent[];
    const lead = agents.find((a) => a.role === "lead");
    if (!lead) did.push(`${hire(db, dir, "formula", { role: "lead", persona: persona(f.lead.persona), personaPath: f.lead.persona }).name} is the lead`);
    else if (f.lead.persona) refresh(lead, persona(f.lead.persona));
    for (const s of f.agents) {
      const have = agents.filter((a) => a.role === "member" && a.hired_by === "formula" && a.persona_path === s.persona);
      for (const a of have) refresh(a, persona(s.persona));
      for (let i = have.length; i < s.count; i++) did.push(`added ${hire(db, dir, "formula", { persona: persona(s.persona), personaPath: s.persona }).name} (${s.persona})`);
    }
  }).immediate();
  return did;
}

/** The goal the team works toward lives in the board. GOAL.md is only a proposal until accepted. */
export function goalState(db: Database, dir: string): { record: string | null; file: string; changed: boolean } {
  const p = paths(dir).goal;
  const file = existsSync(p) ? readFileSync(p, "utf8").trim() : "";
  const record = getMeta(db, "goal");
  return { record, file, changed: record !== file };
}

export function acceptGoal(db: Database, dir: string, by: string): boolean {
  const { record, file, changed } = goalState(db, dir);
  if (!changed) return false;
  db.transaction(() => {
    setMeta(db, "goal", file);
    setMeta(db, "goal_at", now());
    // A changed goal wakes the lead. The first goal doesn't: nothing has started yet.
    const lead = team(db).lead;
    log(db, `${by} ${record === null ? "set" : "changed"} the goal:\n${file}`, record !== null && lead ? [lead] : []);
  }).immediate();
  return true;
}
