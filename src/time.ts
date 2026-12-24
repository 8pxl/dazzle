// Durations ("90m"), clock times ("tomorrow 9am") and display formatting. Clock times are local.
import { fail } from "./dir";

export const now = () => new Date().toISOString();

const UNIT: Record<string, number> = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 };

/** "90m", "2h", "1h30m", "3d" → milliseconds, or null if it isn't a duration. */
export function parseDuration(s: string): number | null {
  const t = s.trim().toLowerCase();
  if (!/^(\d+(\.\d+)?[smhdw])+$/.test(t)) return null;
  let ms = 0;
  for (const [, n, u] of t.matchAll(/(\d+(?:\.\d+)?)([smhdw])/g)) ms += Number(n) * UNIT[u!]!;
  return ms;
}

export function duration(s: string, flag: string): number {
  return parseDuration(s) ?? fail(`${flag}: "${s}" is not a duration. Use forms like 90s, 30m, 2h, 3d.`);
}

/**
 * A point in time: a duration from now, "9am", "17:30", "tomorrow", "tomorrow 9am",
 * "2026-12-25", "2026-12-25 09:00" (all local), or anything Date can parse.
 * With `past`, a duration counts backwards and a bare clock time is never rolled to tomorrow.
 */
export function parseWhen(s: string, flag: string, past = false, from = new Date()): Date {
  const t = s.trim().toLowerCase();
  const dur = parseDuration(t);
  if (dur !== null) return new Date(from.getTime() + (past ? -dur : dur));

  let m = t.match(/^(?:(today|tomorrow|yesterday)\s*)?(?:at\s*)?(?:(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/);
  if (m && (m[1] || m[2])) {
    const [, day, h, min, ap] = m;
    let hour = h === undefined ? (day === "tomorrow" ? 9 : 0) : Number(h);
    if (ap === "pm" && hour < 12) hour += 12;
    if (ap === "am" && hour === 12) hour = 0;
    if (hour > 23 || Number(min ?? 0) > 59) fail(`${flag}: "${s}" is not a valid time`);
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate(), hour, Number(min ?? 0));
    if (day === "tomorrow") d.setDate(d.getDate() + 1);
    else if (day === "yesterday") d.setDate(d.getDate() - 1);
    else if (!day && !past && d <= from) d.setDate(d.getDate() + 1);
    return d;
  }
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ t](\d{1,2}):(\d{2}))?$/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0));
  const d = new Date(s);
  if (isNaN(d.getTime())) fail(`${flag}: can't read "${s}" as a time. Use forms like 90m, 9am, 'tomorrow 9am' or '2026-12-25 09:00'.`);
  return d;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** ISO timestamp → local "2026-12-24 09:05". */
export function fmtTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${pad(Math.floor((s % 3600) / 60))}m`;
  return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600)}h`;
}
