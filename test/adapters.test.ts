import { expect, test } from "bun:test";
import { ADAPTERS } from "../src/adapters";

// Lines in the shape `claude -p --output-format stream-json --verbose` printed on 2026-12-24 (v2.1.354).
const CLAUDE = [
  `{"type":"system","subtype":"init","cwd":"/w","session_id":"5cd6840c-3a23","model":"claude-haiku-5-5","permissionMode":"bypassPermissions"}`,
  `{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"},"session_id":"5cd6840c-3a23"}`,
  `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"dazzle read --unread","description":"Read"}}]}}`,
  `{"type":"user","message":{"content":[{"tool_use_id":"t1","type":"tool_result","content":"Nothing unread.\\n· no new mentions","is_error":false}]}}`,
  `{"type":"system","subtype":"thinking_tokens","estimated_tokens":50}`,
  `{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"","signature":"CAQS"}]}}`,
  `{"type":"assistant","message":{"content":[{"type":"text","text":"done"}]}}`,
  `{"type":"result","subtype":"success","is_error":false,"session_id":"5cd6840c-3a23","total_cost_usd":0.0039,"usage":{"input_tokens":4,"cache_creation_input_tokens":16839,"cache_read_input_tokens":38642,"output_tokens":135}}`,
];

test("claude-code: session, cost and a readable transcript come out of its output", () => {
  const parsed = CLAUDE.map((l) => ADAPTERS["claude-code"]!.parse(l));
  expect(parsed[0]).toEqual({ sessionId: "5cd6840c-3a23" });
  expect(parsed.at(-1)).toMatchObject({ sessionId: "5cd6840c-3a23", sessionUsd: 0.0039, tokens: 4 + 16839 + 38642 + 135 });
  expect(parsed.map((p) => p?.text).filter(Boolean)).toEqual(["$ dazzle read --unread", "    Nothing unread.\n    · no new mentions", "done"]);
  // The session's size is what the model read at its latest turn. A subagent's turns don't count.
  const turn = (extra: string) => ADAPTERS["claude-code"]!.parse(`{"type":"assistant"${extra},"message":{"content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":3,"cache_creation_input_tokens":200,"cache_read_input_tokens":84000,"output_tokens":9}}}`);
  expect(turn("")).toEqual({ text: "hi", context: 84203 });
  expect(turn(`,"parent_tool_use_id":"t9"`)).toEqual({ text: "hi", context: undefined });
  // Anything that isn't JSON (a crash message on stderr, say) is kept as it is.
  expect(ADAPTERS["claude-code"]!.parse("Error: No conversation found with session ID x")).toEqual({ text: "Error: No conversation found with session ID x" });
});

test("claude-code: the command never limits turns, resumes when asked, and reads the prompt from the file", () => {
  const c = ADAPTERS["claude-code"]!;
  const fresh = c.command({ promptFile: "/d/it's/1.prompt", model: "opus", effort: "max", permissionMode: "bypassPermissions" });
  expect(fresh).toBe(`'claude' '-p' '--output-format' 'stream-json' '--verbose' '--model' 'opus' '--effort' 'max' '--permission-mode' 'bypassPermissions' < '/d/it'\\''s/1.prompt'`);
  expect(c.command({ promptFile: "/p", sessionId: "abc" })).toContain(`'--resume' 'abc'`);
  expect(fresh).not.toContain("max-turns");
  expect(Number(c.env!.BASH_MAX_TIMEOUT_MS)).toBeGreaterThanOrEqual(2 * 60 * 60 * 1000); // a two-hour `dazzle wait` survives
  for (const leaked of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT"]) expect(c.strip!.test(leaked)).toBe(true);
  for (const kept of ["CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_API_KEY", "PATH"]) expect(c.strip!.test(kept)).toBe(false);
});

test("command: placeholders are filled and shell-quoted", () => {
  const c = ADAPTERS.command!;
  expect(c.command({ promptFile: "/a b/1.prompt", command: "mytool --prompt-file {prompt_file} --resume {session_id}", sessionId: "s1" })).toBe(`mytool --prompt-file '/a b/1.prompt' --resume 's1' < '/a b/1.prompt'`);
  expect(() => c.command({ promptFile: "/p" })).toThrow('needs command = "..."');
  expect(c.parse(`{"session_id":"s1","usd":0.5,"text":"hi"}`)).toEqual({ sessionId: "s1", usd: 0.5, tokens: undefined, text: "hi" });
  expect(c.parse("plain output")).toEqual({ text: "plain output" });
});

test("codex: the command and events follow its documented CLI", () => {
  const c = ADAPTERS.codex!;
  expect(c.command({ promptFile: "/p", model: "gpt-5", effort: "max", permissionMode: "bypassPermissions", sessionId: "th_1" })).toBe(
    `'codex' 'exec' '--json' '--skip-git-repo-check' '--dangerously-bypass-approvals-and-sandbox' '--model' 'gpt-5' '-c' 'model_reasoning_effort=xhigh' 'resume' 'th_1' '-' < '/p'`,
  );
  expect(c.parse(`{"type":"thread.started","thread_id":"th_1"}`)).toEqual({ sessionId: "th_1" });
  expect(c.parse(`{"type":"item.completed","item":{"type":"agent_message","text":"done"}}`)).toEqual({ text: "done" });
  expect(c.parse(`{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}`)).toEqual({ tokens: 15 });
});
