// Five-field cron: minute hour day-of-month month day-of-week, in local time.
// Supports *, lists (1,3), ranges (1-5) and steps (*/15, 0-30/10). Day-of-week 0 or 7 is Sunday.
import { fail } from "./dir";

type Cron = { min: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; domAny: boolean; dowAny: boolean };

const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function field(spec: string, [lo, hi]: [number, number], expr: string): Set<number> {
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const m = part.match(/^(\*|\d+(?:-(\d+))?)(?:\/(\d+))?$/);
    if (!m) fail(`bad cron expression "${expr}": can't read "${part}"`);
    const [, base, end, stepRaw] = m!;
    const step = Number(stepRaw ?? 1);
    const from = base === "*" ? lo : parseInt(base!);
    const to = base === "*" ? hi : end !== undefined ? Number(end) : stepRaw ? hi : from;
    if (from < lo || to > hi || from > to || step < 1) fail(`bad cron expression "${expr}": "${part}" is out of range ${lo}-${hi}`);
    for (let i = from; i <= to; i += step) out.add(i);
  }
  return out;
}

function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) fail(`bad cron expression "${expr}": expected 5 fields (minute hour day month weekday)`);
  const [min, hour, dom, month, dow] = f.map((s, i) => field(s, RANGES[i]!, expr)) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  if (dow.has(7)) dow.add(0);
  return { min, hour, dom, month, dow, domAny: f[2] === "*", dowAny: f[4] === "*" };
}

/** The first matching minute strictly after `after`, or null for a date that never comes, such as 31 February. */
export function nextFire(expr: string, after: Date): Date | null {
  const c = parseCron(expr);
  const d = new Date(after.getFullYear(), after.getMonth(), after.getDate(), after.getHours(), after.getMinutes() + 1);
  // If both day fields are restricted, either may match (the classic cron rule).
  const dayOk = () => {
    const dom = c.dom.has(d.getDate()), dow = c.dow.has(d.getDay());
    return c.domAny ? dow : c.dowAny ? dom : dom || dow;
  };
  for (let guard = 0; guard < 100_000; guard++) {
    if (!c.month.has(d.getMonth() + 1)) d.setMonth(d.getMonth() + 1, 1), d.setHours(0, 0);
    else if (!dayOk()) d.setDate(d.getDate() + 1), d.setHours(0, 0);
    else if (!c.hour.has(d.getHours())) d.setHours(d.getHours() + 1, 0);
    else if (!c.min.has(d.getMinutes())) d.setMinutes(d.getMinutes() + 1);
    else return d;
  }
  return null;
}
