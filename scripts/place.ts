// Put a built program in its place: bun scripts/place.ts FROM TO
// Nearly all of its 110 MB is the Bun runtime, the same in every build. Written whole to an SD card, that keeps
// the disk busy for 20 s, and everybody who writes to a board waits. So the version before the last is kept beside
// it as TO.old, only the blocks that differ are written into that one, and then the two change names. TO is a whole
// program at every moment, also while the old one is running.
import { closeSync, copyFileSync, existsSync, fdatasyncSync, fstatSync, ftruncateSync, linkSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";

const BLOCK = 1 << 16, STEP = 4 << 20; // what is compared at a time, and what is written before the disk may catch up

/** Make `to` the same as `from`, writing only what differs, a little at a time. */
function update(from: string, to: string): number {
  const a = openSync(from, "r"), b = openSync(to, existsSync(to) ? "r+" : "wx+", 0o755), x = Buffer.alloc(BLOCK), y = Buffer.alloc(BLOCK), size = fstatSync(a).size;
  let wrote = 0, synced = 0;
  for (let at = 0; at < size; at += BLOCK) {
    const n = readSync(a, x, 0, BLOCK, at);
    if (readSync(b, y, 0, BLOCK, at) >= n && x.compare(y, 0, n, 0, n) === 0) continue;
    wrote += writeSync(b, x, 0, n, at);
    if (wrote - synced >= STEP) fdatasyncSync(b), (synced = wrote);
  }
  ftruncateSync(b, size), fdatasyncSync(b), closeSync(a), closeSync(b);
  return wrote;
}

export function place(from: string, to: string): number {
  const spare = `${to}.old`, swap = `${to}.swap`;
  let wrote: number;
  if (process.platform !== "linux") {
    // macOS kills a program whose file was changed in place, and copies a file without writing it.
    rmSync(spare, { force: true }), copyFileSync(from, spare), (wrote = statSync(from).size);
  } else
    try {
      wrote = update(from, spare);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ETXTBSY") throw e;
      rmSync(spare), (wrote = update(from, spare)); // somebody still runs it: they keep the removed file
    }
  rmSync(swap, { force: true });
  if (existsSync(to)) linkSync(to, swap);
  renameSync(spare, to);
  if (existsSync(swap)) renameSync(swap, spare);
  return wrote;
}

if (import.meta.main) {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) throw new Error("usage: bun scripts/place.ts FROM TO");
  console.log(`${to}: ${(place(from, to) / 1e6).toFixed(1)} MB written`);
}
