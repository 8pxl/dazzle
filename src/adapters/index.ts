// Harness adapters: how to start one run of an agent, and how to read what the harness prints.
import { claudeCode } from "./claude-code";
import { codex } from "./codex";
import { command } from "./command";

/** `live`: a FIFO to read the run's input from, as `push` lines, instead of the prompt file. */
/** `slept`: a file that exists once the run has ended itself with `dazzle sleep`. */
export type Start = { promptFile: string; sessionId?: string; model?: string; effort?: string; permissionMode?: string; command?: string; live?: string; slept?: string };
/** `usd` is what this run cost. A harness that reports only the whole session's cost so far, across
 * resumed runs, gives `sessionUsd` instead, and the supervisor works out this run's share. */
/** `context` is how many tokens the session held at the turn just reported: how big it has grown. */
/** `tokens` is what this line adds to the run's count: a run that takes pushed messages may have several turns. */
/** `shown` is a pushed message's ID, once the harness has put it in front of the agent. */
/** `over`: this line ends a turn. */
/** `at` is when a command's output came back, on the lines that say so. */
/** `lifts` is when a usage limit that now refuses the agent lifts, in ms since 1970, as the harness gave it: check it. 0 if none does. */
export type Parsed = { sessionId?: string; tokens?: number; usd?: number; sessionUsd?: number; context?: number; text?: string; shown?: number; over?: true; at?: string; lifts?: number };

export type Adapter = {
  /** A shell command that runs the harness to completion. The prompt is in `promptFile`. */
  command(o: Start): string;
  /** Extra environment for the run. */
  env?: Record<string, string>;
  /** Variables from the supervisor's own environment that must not leak into the run. */
  strip?: RegExp;
  /** One line of the harness's output: what it tells us, and how to show it in a transcript. */
  parse(line: string): Parsed | null;
  /**
   * For a harness that can take messages while it works: `line` turns a text into one line of its
   * input, and `done` is a `grep -E` pattern for the output line that ends the run's turn.
   */
  push?: { line(text: string): string; done: string };
  /**
   * For a harness with `push` that does its slow start before it reads its input. It answers the line `ask` with output
   * that has `answer` in it, once it has started, and does nothing else. `reads` differs once anything has changed that
   * it reads at its start, and throws if that can't be told or if nothing may be started ahead.
   */
  ahead?: { ask: string; answer: string; reads(cwd: string, sessionId: string, env: Record<string, string>): string };
};

export const ADAPTERS: Record<string, Adapter> = { "claude-code": claudeCode, codex, command };
