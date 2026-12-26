import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ADAPTERS } from "../src/adapters";
import { TESTED } from "../src/adapters/claude-code";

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
  // Printed by v2.1.358, run against a fake API: a limit that is reached, and a resume whose session is gone. The second names a session that isn't there.
  const parse = ADAPTERS["claude-code"]!.parse;
  expect(parse(`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1798213340,"rateLimitType":"five_hour","overageStatus":"rejected","isUsingOverage":false},"session_id":"14f0563e"}`)).toEqual({ lifts: 1798213340_000 });
  expect(parsed[1]).toEqual({ lifts: 0 });
  expect(parse(`{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"session_id":"11111111-2222","total_cost_usd":0,"usage":{},"errors":["No conversation found with session ID: 11111111-2222"]}`)).toEqual({ text: "(the run could not start) No conversation found with session ID: 11111111-2222" });
  // Anything that isn't JSON (a crash message on stderr, say) is kept as it is.
  expect(ADAPTERS["claude-code"]!.parse("Error: No conversation found with session ID x")).toEqual({ text: "Error: No conversation found with session ID x" });
});

test("claude-code: the command never limits turns and reads the prompt from the file", () => {
  const c = ADAPTERS["claude-code"]!;
  const fresh = c.command({ promptFile: "/d/it's/1.prompt", model: "opus", effort: "max", permissionMode: "bypassPermissions" });
  expect(fresh).toBe(`'claude' '-p' '--output-format' 'stream-json' '--verbose' '--strict-mcp-config' '--disable-slash-commands' '--model' 'opus' '--effort' 'max' '--permission-mode' 'bypassPermissions' < '/d/it'\\''s/1.prompt'`);
  expect(Number(c.env!.BASH_MAX_TIMEOUT_MS)).toBeGreaterThanOrEqual(2 * 60 * 60 * 1000); // a two-hour `dazzle wait` survives
  for (const leaked of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT"]) expect(c.strip!.test(leaked)).toBe(true);
  for (const kept of ["CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_API_KEY", "PATH"]) expect(c.strip!.test(kept)).toBe(false);
});

test("claude-code: the hook that ends a run at `dazzle sleep` stops only a run that slept, and never where the human has a Stop hook", () => {
  const root = mkdtempSync(join(tmpdir(), "dazzle-hook-")), slept = join(root, "it's 1.slept"), claude = join(root, ".claude");
  mkdirSync(claude);
  writeFileSync(join(claude, "settings.json"), `{"hooks":{"SubagentStop":[]}}`);
  // What the shell hands to `claude` as --settings, and what that hook then prints.
  const cmd = ADAPTERS["claude-code"]!.command({ promptFile: "/dev/null", slept }).replace("'claude'", "printf '%s\\n'");
  const settings = JSON.parse(Bun.spawnSync(["sh", "-c", cmd]).stdout.toString().split("--settings\n")[1]!);
  const hook = settings.hooks.PostToolUse[0].hooks[0];
  const run = () => Bun.spawnSync(["sh", "-c", hook.command], { env: { PATH: process.env.PATH, HOME: join(root, "home"), CLAUDE_PROJECT_DIR: root } });
  expect(run().stdout.toString()).toBe("");
  writeFileSync(slept, "");
  expect(JSON.parse(run().stdout.toString())).toMatchObject({ continue: false });
  writeFileSync(join(claude, "settings.local.json"), `{"hooks":{"Stop":[]}}`);
  expect(run().stdout.toString()).toBe("");
  expect(run().exitCode).toBe(0);
  rmSync(root, { recursive: true });
});

test("claude-code: what a process reads at its start is one fingerprint, and nothing is started ahead where that can't be told for sure", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dazzle-ahead-"))), cwd = join(root, "a", "b"), conf = join(root, "conf"), session = join(conf, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "s1.jsonl");
  const write = (f: string, text: string, flag = "w") => (mkdirSync(dirname(f), { recursive: true }), writeFileSync(f, text, { flag }));
  const reads = () => ADAPTERS["claude-code"]!.ahead!.reads(cwd, "s1", { PATH: root, HOME: root, CLAUDE_CONFIG_DIR: conf, CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(root, "managed") });
  const link = (to: string) => (rmSync(join(root, "claude"), { force: true }), symlinkSync(join(root, to), join(root, "claude")));
  mkdirSync(cwd, { recursive: true });
  for (const v of [TESTED[0]!, "9.9.9"]) writeFileSync(join(root, v), "", { mode: 0o755 });
  link(TESTED[0]!);
  write(join(conf, ".claude.json"), '{"oauthAccount":{"accountUuid":"1"}}');
  expect(reads).toThrow(); // no session to resume
  write(session, '{"uuid":"1"}\n');

  // What Claude Code writes there itself is no change. A folder of synced plugins that is empty but for its notes is no plugin.
  let last = reads();
  write(session, '{"type":"title"}\n', "a");
  write(join(conf, "history.jsonl"), "x");
  write(join(conf, ".claude.json"), '{"numStartups":2,"oauthAccount":{"accountUuid":"1"}}');
  write(join(conf, "plugins/synced/x/.marketplaces.json"), "{}");
  expect(reads()).toBe(last);
  const edits = [[session, '{"uuid":"2"}'], [join(conf, "settings.json"), '{"enabledPlugins":{"p@m":false}}'], [join(conf, ".credentials.json"), "{}"], [join(conf, "agents/x.md"), "me@example.com"], [join(dirname(session), "memory/MEMORY.md"), "x"], [join(root, "CLAUDE.md"), "x"], [join(cwd, ".mcp.json"), "{}"], [join(conf, ".claude.json"), '{"oauthAccount":{"accountUuid":"2"}}']];
  for (const [f, text] of edits) {
    write(f!, text!);
    expect(reads()).not.toBe(last);
    last = reads();
  }

  // Each of these rules a standby out, and it is allowed again once that is gone.
  const refused: [string, string, string][] = [
    [join(root, "a/CLAUDE.md"), "Read this too: @docs/more.md", "may refer to another file"],
    [join(cwd, ".claude/rules/deep/x.md"), "@~/x.md", "may refer to another file"],
    [join(cwd, ".claude/settings.local.json"), '{"enabledPlugins":{"p@m":true}}', "plugins"],
    [join(conf, "plugins/synced/x/plugin/plugin.json"), "{}", "plugins"],
    [join(conf, "dev-mods/x/mod.json"), "{}", "plugins"],
    [join(root, "managed/managed-settings.json"), "{}", "managed settings"],
    [join(conf, "remote-settings.json"), "{}", "managed settings"],
    [join(cwd, ".claude/settings.json"), '{"hooks":{"SessionStart":[]}}', "hook"],
    [join(cwd, ".claude/settings.json"), "{", "JSON"],
  ];
  for (const [f, text, why] of refused) {
    write(f, text);
    expect(reads).toThrow(why);
    rmSync(f);
    if (/(synced|dev-mods|managed)\//.test(f)) rmSync(dirname(f), { recursive: true });
    expect(reads()).toBe(last);
  }
  rmSync(join(conf, ".claude.json"));
  expect(reads).toThrow();
  write(join(conf, ".claude.json"), '{"oauthAccount":{"accountUuid":"2"}}');

  // Another version, or a script that picks one.
  link("9.9.9");
  expect(reads).toThrow("not a version of Claude Code they were tested with");
  rmSync(join(root, "claude"));
  writeFileSync(join(root, "claude"), `#!/bin/sh\nexec ${join(root, TESTED[0]!)} "$@"`, { mode: 0o755 });
  expect(reads).toThrow("not a version of Claude Code they were tested with");
  rmSync(root, { recursive: true });
});

test("command: placeholders are filled and shell-quoted", () => {
  const c = ADAPTERS.command!;
  expect(c.command({ promptFile: "/a b/1.prompt", command: "mytool --prompt-file {prompt_file} --resume {session_id}", sessionId: "s1" })).toBe(`mytool --prompt-file '/a b/1.prompt' --resume 's1' < '/a b/1.prompt'`);
  expect(() => c.command({ promptFile: "/p" })).toThrow('needs command = "..."');
});
