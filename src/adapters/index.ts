// Harness adapters: how to start one run of an agent, and how to read what the harness prints.
import { claudeCode } from "./claude-code";
import { codex } from "./codex";
import { command } from "./command";

export type Start = { promptFile: string; sessionId?: string; model?: string; effort?: string; permissionMode?: string; command?: string };
/** `usd` is what this run cost. A harness that reports only the whole session's cost so far, across
 * resumed runs, gives `sessionUsd` instead, and the supervisor works out this run's share. */
/** `context` is how many tokens the session held at the turn just reported: how big it has grown. */
export type Parsed = { sessionId?: string; tokens?: number; usd?: number; sessionUsd?: number; context?: number; text?: string };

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
