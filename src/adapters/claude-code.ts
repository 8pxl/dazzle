// Claude Code, headless: `claude -p` with the prompt on stdin and one JSON event per output line.
// With push_messages, stdin is a stream of JSON messages instead: the prompt, then whatever the
// supervisor pushes. Claude Code hands each one to the agent between tool calls and echoes it back.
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
};
