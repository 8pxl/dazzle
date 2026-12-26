// The formula (dazzle.toml): parse, validate, normalize. The applied copy lives in the board's meta table.
import type { Database } from "bun:sqlite";
import { nextFire } from "./cron";
import { getMeta } from "./db";
import { fail } from "./dir";

export type Conf = {
  harness: string;
  model?: string;
  effort?: string;
  permission_mode?: string;
  workspace: string; // worktree | shared | private
  command?: string; // for the `command` harness
  push_messages?: boolean; // Claude Code only; unset is on for Linux, off elsewhere: the human's and the lead's messages reach a running agent
};
export type Seed = Partial<Conf> & { persona: string; count: number; schedule: string[] };
export type Formula = {
  name: string;
  max_agents: number;
  human: string;
  usd_per_day?: number;
  defaults: Conf;
  lead: Partial<Conf> & { persona?: string; schedule: string[] };
  agents: Seed[];
  rules: string[];
};

export const HARNESSES = ["claude-code", "codex", "command"];
export const RESERVED = ["human", "lead", "all", "system", "formula"];
export const validName = (s: string) => /^[a-z][a-z0-9_-]{0,30}$/.test(s) && !RESERVED.includes(s);

const CONF_KEYS = ["harness", "model", "effort", "permission_mode", "workspace", "command", "push_messages"];
const WORKSPACES = ["worktree", "shared", "private"];

function keys(table: Record<string, unknown>, allowed: string[], where: string) {
  for (const k of Object.keys(table)) if (!allowed.includes(k)) fail(`dazzle.toml: unknown key "${k}" in ${where}. Known keys: ${allowed.join(", ")}`);
}

function conf(t: Record<string, unknown>, where: string): Partial<Conf> {
  const out: Record<string, string | boolean> = {};
  for (const k of CONF_KEYS) {
    if (t[k] === undefined) continue;
    const want = k === "push_messages" ? "boolean" : "string";
    if (typeof t[k] !== want) fail(`dazzle.toml: ${where}.${k} must be ${want === "boolean" ? "true or false" : "a string"}`);
    out[k] = t[k] as string | boolean;
  }
  if (typeof out.harness === "string" && !HARNESSES.includes(out.harness)) fail(`dazzle.toml: ${where}.harness must be one of ${HARNESSES.join(", ")}`);
  if (typeof out.workspace === "string" && !WORKSPACES.includes(out.workspace)) fail(`dazzle.toml: ${where}.workspace must be one of ${WORKSPACES.join(", ")}`);
  return out;
}

function schedule(v: unknown, where: string): string[] {
  const list = v === undefined ? [] : typeof v === "string" ? [v] : v;
  if (!Array.isArray(list) || list.some((s) => typeof s !== "string")) fail(`dazzle.toml: ${where}.schedule must be a list of cron strings`);
  for (const s of list as string[]) if (!nextFire(s, new Date())) fail(`dazzle.toml: ${where}.schedule: "${s}" never fires, no year has that date`);
  return list as string[];
}

export function parseFormula(text: string): Formula {
  let t: Record<string, any>;
  try {
    t = Bun.TOML.parse(text) as Record<string, any>;
  } catch (e) {
    return fail(`dazzle.toml: ${(e as Error).message}`);
  }
  keys(t, ["dazzle", "defaults", "lead", "agent", "rule"], "the top level");
  const d = t.dazzle ?? {};
  keys(d, ["name", "max_agents", "human", "usd_per_day"], "[dazzle]");
  const max = d.max_agents ?? 6;
  if (!Number.isInteger(max) || max < 1) fail("dazzle.toml: max_agents must be a whole number, 1 or more");
  const human = String(d.human ?? "human").toLowerCase();
  if (human !== "human" && !validName(human)) fail(`dazzle.toml: human = "${human}" is not a usable handle (lowercase letters, digits, - and _)`);
  if (d.usd_per_day !== undefined && !(typeof d.usd_per_day === "number" && d.usd_per_day > 0)) fail("dazzle.toml: usd_per_day must be a positive number");

  keys(t.defaults ?? {}, CONF_KEYS, "[defaults]");
  const defaults = { harness: "claude-code", workspace: "worktree", ...conf(t.defaults ?? {}, "[defaults]") } as Conf;

  const l = t.lead ?? {};
  keys(l, [...CONF_KEYS, "persona", "schedule"], "[lead]");
  const lead = { ...conf(l, "[lead]"), persona: l.persona as string | undefined, schedule: schedule(l.schedule, "[lead]") };

  const agents: Seed[] = (t.agent ?? []).map((a: Record<string, any>, i: number) => {
    const where = `[[agent]] #${i + 1}`;
    keys(a, [...CONF_KEYS, "persona", "count", "schedule"], where);
    if (typeof a.persona !== "string") fail(`dazzle.toml: ${where} needs persona = "personas/<file>.md"`);
    const count = a.count ?? 1;
    if (!Number.isInteger(count) || count < 0) fail(`dazzle.toml: ${where}.count must be a whole number`);
    return { ...conf(a, where), persona: a.persona, count, schedule: schedule(a.schedule, where) };
  });
  const seeds = agents.reduce((n, a) => n + a.count, 0);
  if (1 + seeds > max) fail(`dazzle.toml: the lead plus ${seeds} seed agents is more than max_agents = ${max}`);

  const rules = (t.rule ?? []).map((r: Record<string, any>, i: number) => {
    if (typeof r.text !== "string" || !r.text.trim()) fail(`dazzle.toml: [[rule]] #${i + 1} needs text = "..."`);
    return r.text.trim() as string;
  });
  return { name: String(d.name ?? "dazzle"), max_agents: max, human, usd_per_day: d.usd_per_day, defaults, lead, agents, rules };
}

/** The formula as last applied. Agents and the supervisor read this, never the file. */
export function appliedFormula(db: Database): Formula {
  const raw = getMeta(db, "formula");
  return raw ? (JSON.parse(raw) as Formula) : fail("this dazzle isn't set up on this machine yet. Run `dazzle init`.");
}

/** Effective settings for one agent: its own columns, then its formula entry, then the defaults. */
export function agentConf(f: Formula, a: { role: string; persona_path: string | null; hired_by: string; harness: string | null; model: string | null }): Conf & { schedule: string[] } {
  const entry = a.role === "lead" ? f.lead : a.hired_by === "formula" ? f.agents.find((s) => s.persona === a.persona_path) : undefined;
  const c = { ...f.defaults, ...(entry ?? {}) } as Conf & { schedule?: string[] };
  if (a.harness) c.harness = a.harness;
  if (a.model) c.model = a.model;
  return { ...c, schedule: entry?.schedule ?? [] };
}
