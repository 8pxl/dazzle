// Making an agent's git worktree. That can take long in a big repository, so git does it in a process of
// its own, and the agent starts once it is done: the supervisor and the other agents don't wait.
//
// The workspace lies inside the owner's project, and git run in a folder that is not a repository goes up
// until it finds one. So nothing here runs git in the workspace, or changes a workspace that is there.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { paths, shq } from "./dir";

// The `checkout` file holds this shell's pid until the worktree is whole or git has given up and cleaned up.
// Git writes a worktree's index when every file is there.
const MAKE = `echo $$ > "$4"
git -C "$1" worktree add -b "$3" "$2" || [ -e "$2" ] || git -C "$1" worktree add "$2" "$3"
[ ! -e "$2" ] || (cd "$2" && [ -e "$(sed 's/^gitdir: //' .git)/index" ]) && rm -f "$4"`;
const CUT = "cut off";

/**
 * Have git make an agent's worktree on branch dazzle/<name>, if it has no workspace yet: "started", and `done`
 * is called at the end. "busy" if git, started by an earlier supervisor, is still at it: ask again later.
 * One that was cut off is left as it is, and the agent works in the project root. `say` tells how to mend it, once.
 */
export function makeWorktree(dir: string, name: string, say: (line: string) => void, done: () => void): "started" | "busy" | null {
  const root = dirname(dir), ws = paths(dir).workspace(name), mark = paths(dir).checkout(name);
  const maker = existsSync(mark) ? readFileSync(mark, "utf8").trim() : "";
  if (maker && Bun.spawnSync(["ps", "-ww", "-o", "command=", "-p", maker]).stdout.toString().includes(` dazzle/${name} `)) return "busy";
  if (existsSync(ws)) {
    if (existsSync(mark) && maker !== CUT) {
      say(`${name} works in the project folder: git was cut off while making its worktree. What there is of it was left alone. To have it made again, delete ${ws} and then run, in the project: git worktree remove --force --force ${shq(ws)}`);
      writeFileSync(mark, CUT);
    }
    return null;
  }
  // What GIT_DIR and the like point to is not this project.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|NAMESPACE|PREFIX)$/.test(k)));
  if (Bun.spawnSync(["git", "-C", root, "rev-parse", "--verify", "HEAD"], { env, stdout: "ignore", stderr: "ignore" }).exitCode !== 0) return null;
  const child = spawn("/bin/sh", ["-c", MAKE, "sh", root, ws, `dazzle/${name}`, mark], { env, detached: true, stdio: "ignore" });
  child.on("exit", done);
  child.on("error", done);
  child.unref();
  return "started";
}
