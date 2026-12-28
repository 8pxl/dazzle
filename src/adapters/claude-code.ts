// Claude Code, headless: `claude -p` with the prompt on stdin and one JSON event per output line.
// With push_messages, stdin is a stream of JSON messages instead: the prompt, then whatever the
// supervisor pushes. Claude Code hands each one to the agent between tool calls and echoes it back.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { shq } from "../dir";
import type { Adapter } from "./index";

const DAY = String(24 * 60 * 60 * 1000);

const clip = (s: string, n = 4000) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s);
const indent = (s: string) => s.replace(/^/gm, "    ");

function block(b: any): string | null {
  if (b.type === "text") return b.text;
  if (b.type === "thinking") return b.thinking ? `(thinking) ${b.thinking}` : null;
  if (b.type === "tool_use") return b.name === "Bash" ? `$ ${b.input?.command}` : `[${b.name}] ${JSON.stringify(b.input)}`;
  if (b.type === "tool_result") {
    const c = typeof b.content === "string" ? b.content : (b.content ?? []).map((x: any) => x.text ?? `[${x.type}]`).join("\n");
    return c ? indent(clip(c)) : null;
  }
  return null;
}

/**
 * Claude Code calls the model again after every command, so after `dazzle sleep` it would do so only to
 * say goodbye. This hook ends the turn there instead, if the run has really slept. It adds to the human's
 * own settings and hooks, and starts only after a command that seems to have `dazzle sleep` in it. A turn
 * ended this way skips `Stop` hooks, so where the human has one, in their settings or a plugin, it does
 * nothing. If it does nothing or fails, the agent says goodbye as before.
 */
const endAtSleep = (slept: string) => {
  // The next run is shown the reason too, below what woke it.
  const stop = JSON.stringify({ continue: false, stopReason: "The run that called dazzle sleep ended there, as it should. If you have been woken since, this is a new run: carry on." });
  const stopHook = `c="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; p="$CLAUDE_PROJECT_DIR/.claude"; grep -rqs --include='*.json' --exclude-dir=marketplaces '"Stop"' "$c/settings.json" "$c/plugins" "$p/settings.json" "$p/settings.local.json" /etc/claude-code "/Library/Application Support/ClaudeCode"`;
  const command = `[ -e ${shq(slept)} ] || exit 0; ${stopHook} && exit 0; echo ${shq(stop)}`;
  return JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", if: "Bash(dazzle sleep *)", command }] }] } });
};

/**
 * The versions of Claude Code an agent's next process may be started ahead with, as `reads` is a list of what they
 * were seen to read. To add one, install it, run `DAZZLE_REAL_CLAUDE=1 bun test test/standby.test.ts`, which says if
 * it reads anything else, and add it here if that passes. No model is called.
 */
export const TESTED = ["2.1.358"];
/** What people and agents edit in a `.claude` folder, but for skills and commands, which an agent never gets. */
const EDITED = ["settings.json", "settings.local.json", ".credentials.json", "CLAUDE.md", "AGENTS.md", "agents", "output-styles", "rules", "workflows"];

/** All that Claude Code reads at its start, and the last entry of the session. Throws where that can't be told for sure. */
function reads(cwd: string, sessionId: string, env: Record<string, string>): string {
  const no = (why: string) => { throw new Error(why); };
  // Its installer makes `claude` a link to a file named after the version. A script that picks one is not that.
  const claude = realpathSync(Bun.which("claude", { PATH: env.PATH! })!), home = env.HOME ?? homedir(), conf = env.CLAUDE_CONFIG_DIR ?? join(home, ".claude");
  if (!TESTED.includes(basename(claude))) no(`${claude} is not a version of Claude Code they were tested with`);
  for (const f of ["/etc/claude-code", env.CLAUDE_CODE_MANAGED_SETTINGS_PATH ?? "", join(conf, "remote-settings.json")]) if (existsSync(f)) no(`there are managed settings, in ${f}`);
  for (const f of ["plugins/synced/*/*", "dev-mods/*"]) if (!new Bun.Glob(f).scanSync({ cwd: conf, onlyFiles: false }).next().done) no("there are plugins");
  const found = [claude], project = join(conf, "projects", realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, "-"));
  const look = (f: string) => {
    const s = statSync(f, { throwIfNoEntry: false });
    if (s?.isDirectory()) return readdirSync(f).forEach((n) => look(join(f, n)));
    if (!s) return;
    const text = readFileSync(f, "utf8");
    if (found.push(f, text) > 400) no("there are over 200 files to compare");
    if (f.endsWith(".md") && /\B@/.test(text)) no(`${f} may refer to another file with an @`);
    if (!/settings(\.local)?\.json$/.test(f)) return;
    const { enabledPlugins = {}, hooks = {} } = JSON.parse(text);
    if (Object.values(enabledPlugins).some(Boolean)) no("there are plugins");
    if (hooks.SessionStart || hooks.SessionEnd) no("there is a hook on a session's start or end"); // it would run for a process that may never be used
  };
  for (const f of [join(home, ".config/anthropic"), join(project, "memory/MEMORY.md"), ...EDITED.map((n) => join(conf, n))]) look(f);
  for (let d = cwd, up = ""; d !== up; up = d, d = dirname(d)) for (const n of ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".mcp.json", ...EDITED.map((n) => join(".claude", n))]) look(join(d, n));
  // The rest of this file is caches and counters, which change all the time.
  const { oauthAccount: who, env: vars, primaryApiKey, customApiKeyResponses, projects } = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR ?? home, ".claude.json"), "utf8"));
  found.push(JSON.stringify([who?.accountUuid, who?.organizationUuid, vars, primaryApiKey, customApiKeyResponses, projects?.[cwd]?.allowedTools]));
  const fd = openSync(join(project, `${sessionId}.jsonl`), "r");
  const end = Buffer.alloc(65_536), n = readSync(fd, end, 0, end.length, Math.max(0, fstatSync(fd).size - end.length));
  closeSync(fd);
  // The last with an ID: a process that resumes a session first adds a few notes, which have none.
  return [...found, end.toString("utf8", 0, n).match(/"uuid":"[^"]+"/g)!.at(-1)].join("\n");
}

export const claudeCode: Adapter = {
  command: (o) =>
    [
      "claude", "-p", "--output-format", "stream-json", "--verbose",
      // An agent gets the built-in tools and nothing of the human's own: not their MCP connectors
      // and not their skills. Both would ride along in every turn's context, and an unattended
      // agent has no business holding the human's connected accounts.
      "--strict-mcp-config", "--disable-slash-commands",
      ...(o.model ? ["--model", o.model] : []),
      ...(o.effort ? ["--effort", o.effort] : []),
      ...(o.permissionMode ? ["--permission-mode", o.permissionMode] : []),
      ...(o.sessionId ? ["--resume", o.sessionId] : []),
      ...(o.live ? ["--input-format", "stream-json", "--replay-user-messages"] : []),
      ...(o.slept ? ["--settings", endAtSleep(o.slept)] : []),
    ]
      .map(shq)
      .join(" ") + ` < ${shq(o.live ?? o.promptFile)}`,
  // No turn limit is ever passed. Shell timeouts are raised so a long `dazzle wait` isn't cut short.
  env: { BASH_DEFAULT_TIMEOUT_MS: DAY, BASH_MAX_TIMEOUT_MS: DAY },
  // A supervisor started from inside a Claude Code session must not pass that session on.
  strip: /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_AGENT_SDK_VERSION|AI_AGENT|CLAUDE_CODE_(ENTRYPOINT|EXECPATH|SESSION|CHILD|MESSAGING|PERSONS|STARTER))/,
  parse(line) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return line.trim() ? { text: line } : null;
    }
    if (e.type === "system" && e.subtype === "init") return { sessionId: e.session_id };
    if (e.type === "assistant" || e.type === "user") {
      const content = e.message?.content;
      // A message echoed from the run's input: the prompt, already in the transcript, or a pushed one, when the agent is shown it.
      if (e.type === "user" && typeof content === "string") {
        const pushed = /^\[dazzle: message #(\d+)\]/.exec(content);
        return pushed ? { text: content, shown: Number(pushed[1]) } : null;
      }
      const text = (typeof content === "string" ? [content] : (content ?? []).map(block)).filter(Boolean).join("\n");
      // What the model read at this turn is the session's size. A subagent's turns are its own, not the session's.
      const u = e.type === "assistant" && !e.parent_tool_use_id ? e.message?.usage : undefined;
      const context = u ? (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) : undefined;
      const at = e.type === "user" && typeof e.timestamp === "string" ? e.timestamp : undefined;
      return text || context || at ? { text: text || undefined, context, at } : null;
    }
    // Printed when a limit's state changes. `resetsAt` is in seconds.
    if (e.type === "rate_limit_event") return { lifts: e.rate_limit_info?.status === "rejected" ? e.rate_limit_info.resetsAt * 1000 : 0 };
    // A run that never began, such as a resume whose session is gone. The session it names is the missing one, not one to resume.
    if (e.type === "result" && e.is_error && e.num_turns === 0) return { text: `(the run could not start) ${e.errors?.join("; ") ?? e.subtype}` };
    if (e.type === "result") {
      // total_cost_usd counts the whole session, earlier resumed runs included; usage is this turn's alone.
      const u = e.usage ?? {};
      const tokens = (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      return { sessionId: e.session_id, sessionUsd: e.total_cost_usd, tokens, over: true, text: e.is_error ? `(the run ended with an error) ${e.result ?? e.subtype}` : undefined };
    }
    return null;
  },
  push: {
    line: (text) => JSON.stringify({ type: "user", message: { role: "user", content: text } }),
    // The result line, whatever order its keys come in.
    done: '"type":"result".*"total_cost_usd"|"total_cost_usd".*"type":"result"',
  },
  // A control request is answered once the session is loaded. There is none of this name, so nothing else happens.
  ahead: { ask: '{"type":"control_request","request_id":"ready","request":{"subtype":"ping"}}', answer: '"control_response"', reads },
};
