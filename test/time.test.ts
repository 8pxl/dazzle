import { expect, test } from "bun:test";
import { nextFire } from "../src/cron";
import { parseDuration, parseWhen } from "../src/time";

const at = (s: string) => new Date(s); // local time, like cron
const next = (expr: string, after: string) => {
  const d = nextFire(expr, at(after));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

test("cron: next fire", () => {
  expect(next("0 9 * * *", "2026-12-24T08:59:00")).toBe("2026-12-24 09:00");
  expect(next("0 9 * * *", "2026-12-24T09:00:00")).toBe("2026-12-25 09:00"); // strictly after
  expect(next("*/15 * * * *", "2026-12-24T09:07:30")).toBe("2026-12-24 09:15");
  expect(next("0 12 * * 1,3,5", "2026-12-24T13:00:00")).toBe("2026-12-25 12:00"); // Thu → Fri
  expect(next("0 12 * * 1,3,5", "2026-12-25T13:00:00")).toBe("2026-12-28 12:00"); // Fri → Mon
  expect(next("30 18 31 * *", "2026-12-31T19:00:00")).toBe("2027-01-31 18:30"); // year rollover
  expect(next("0 0 29 2 *", "2026-03-01T00:00:00")).toBe("2028-02-29 00:00"); // leap day
  expect(next("0 0 * * 7", "2026-12-24T00:00:00")).toBe("2026-12-27 00:00"); // 7 is Sunday
  expect(next("0 9 13 * 5", "2026-12-24T00:00:00")).toBe("2026-12-25 09:00"); // day-of-month OR weekday
  expect(next("10-20/5 8-9 * * *", "2026-12-24T08:16:00")).toBe("2026-12-24 08:20");
});

test("cron: bad expressions are rejected with the expression named", () => {
  for (const bad of ["* * * *", "60 * * * *", "* 24 * * *", "a * * * *", "5-1 * * * *", "*/0 * * * *"]) expect(() => nextFire(bad, new Date())).toThrow(/cron/);
  expect(() => nextFire("0 0 31 2 *", new Date())).toThrow(/never fires/);
});

test("durations", () => {
  expect(parseDuration("90m")).toBe(90 * 60_000);
  expect(parseDuration("1h30m")).toBe(90 * 60_000);
  expect(parseDuration("3d")).toBe(3 * 86_400_000);
  expect(parseDuration("tomorrow")).toBeNull();
  expect(parseDuration("9am")).toBeNull();
});

test("clock times are local and roll forward", () => {
  const from = at("2026-12-24T10:00:00");
  const w = (s: string, past = false) => parseWhen(s, "--until", past, from);
  expect(w("2h")).toEqual(at("2026-12-24T12:00:00"));
  expect(w("9am")).toEqual(at("2026-12-25T09:00:00")); // already past today
  expect(w("5pm")).toEqual(at("2026-12-24T17:00:00"));
  expect(w("17:30")).toEqual(at("2026-12-24T17:30:00"));
  expect(w("tomorrow 9am")).toEqual(at("2026-12-25T09:00:00"));
  expect(w("tomorrow")).toEqual(at("2026-12-25T09:00:00"));
  expect(w("12am")).toEqual(at("2026-12-25T00:00:00"));
  expect(w("2026-12-25 09:00")).toEqual(at("2026-12-25T09:00:00"));
  expect(w("3d", true)).toEqual(at("2026-12-21T10:00:00")); // --since counts backwards
  expect(w("9am", true)).toEqual(at("2026-12-24T09:00:00")); // and never rolls forward
  expect(() => w("soonish")).toThrow(/can't read/);
  expect(() => w("25:00")).toThrow(/not a valid time/);
});
