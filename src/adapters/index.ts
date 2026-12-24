// Harness adapters: how to start one run of an agent, and how to read what the harness prints.
import { claudeCode } from "./claude-code";
import { codex } from "./codex";
import { command } from "./command";

export type Start = { promptFile: string; sessionId?: string; model?: string; effort?: string; permissionMode?: string; command?: string };
export type Parsed = { sessionId?: string; tokens?: number; usd?: number; text?: string };

export type Adapter = {
  /** A shell command that runs the harness to completion. The prompt is in `promptFile`. */
  command(o: Start): string;
  /** Extra environment for the run. */
  env?: Record<string, string>;
  /** Variables from the supervisor's own environment that must not leak into the run. */
  strip?: RegExp;
  /** One line of the harness's output: what it tells us, and how to show it in a transcript. */
  parse(line: string): Parsed | null;
};

export const ADAPTERS: Record<string, Adapter> = { "claude-code": claudeCode, codex, command };
