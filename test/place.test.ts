import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { place } from "../scripts/place";

setDefaultTimeout(120_000);

test("a program is put in place whole, by writing only what differs from the version before the last", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dazzle-place-")), to = join(dir, "prog"), from = join(dir, "built");
  const version = (n: number, size = 5_000_000) => {
    const b = Buffer.alloc(size, "runtime ");
    b.fill(`v${n}`, 3_000_000, 3_000_100); // a few bytes in one block
    b.fill(`v${n}`, size - 70_000); // and the end
    writeFileSync(from, b);
    return b;
  };
  try {
    const wrote: number[] = [];
    for (const [n, size] of [[1], [2], [3], [4, 5_200_000], [5, 4_900_000], [6]] as [number, number?][]) {
      const want = version(n, size);
      wrote.push(place(from, to));
      expect(readFileSync(to).equals(want)).toBe(true);
      expect(statSync(to).mode & 0o111).toBe(0o111);
      expect(existsSync(`${to}.swap`)).toBe(false);
    }
    expect(wrote.slice(0, 2)).toEqual([5_000_000, 5_000_000]); // nothing to start from yet
    if (process.platform === "linux") expect(Math.max(...wrote.slice(2))).toBeLessThan(600_000);

    // Both the program and the version before it are running: they go on, and the new one is whole.
    for (const f of [to, `${to}.old`]) rmSync(f), copyFileSync("/bin/sleep", f), chmodSync(f, 0o755);
    const running = [to, `${to}.old`].map((f) => Bun.spawn([f, "30"]));
    const want = version(7);
    place(from, to);
    expect(readFileSync(to).equals(want)).toBe(true);
    expect(readFileSync(`${to}.old`).equals(readFileSync("/bin/sleep"))).toBe(true);
    expect(running.map((p) => p.exitCode)).toEqual([null, null]);
    for (const p of running) p.kill();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
