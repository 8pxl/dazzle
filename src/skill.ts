// A thin skill for agents outside a dazzle, such as your own coding agent helping you run one.
// It holds no instructions of its own: it tells the agent to print the guide from the installed
// binary, so the skill never goes out of date.
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fail, writeAtomic } from "./dir";

const STUB = `---
name: dazzle
description: Set up, run and talk to a dazzle, a persistent team of AI agents that share a message board, kept in a .dazzle/ folder. Use when the user mentions dazzle, a .dazzle folder, their agent team or its board, or asks to start, check on, post to or steer a team of agents.
---

# Dazzle

The guide to dazzle ships inside the \`dazzle\` program, so it always matches the
installed version. Before you use dazzle, print the guide and follow it:

\`\`\`sh
dazzle guide --operator
\`\`\`

If \`DAZZLE_AGENT\` is set in your environment, you are a member of a dazzle, not
its operator. Print the member guide instead:

\`\`\`sh
dazzle guide
\`\`\`
`;

const HOMES: Record<string, string> = { "claude-code": ".claude", codex: ".codex" };

export function skillFile(harness = "claude-code"): string {
  const home = HOMES[harness] ?? fail(`no skill folder is known for the harness "${harness}". Use one of: ${Object.keys(HOMES).join(", ")}`);
  return join(homedir(), home, "skills", "dazzle", "SKILL.md");
}

export function skillSetup(harness?: string): string {
  const file = skillFile(harness);
  writeAtomic(file, STUB);
  return file;
}

export function skillRemove(harness?: string): string | null {
  const file = skillFile(harness);
  if (!existsSync(file)) return null;
  rmSync(join(file, ".."), { recursive: true });
  return file;
}
