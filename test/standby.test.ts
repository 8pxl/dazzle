// What standbys take for granted about Claude Code, checked with the installed one against a fake model on this
// machine: nothing leaves it. Run this before adding a version to TESTED in src/adapters/claude-code.ts:
//   DAZZLE_REAL_CLAUDE=1 bun test test/standby.test.ts
// It needs Linux and `strace`, which shows every file Claude Code looks at. It takes about 20 seconds.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { claudeCode, TESTED } from "../src/adapters/claude-code";

/** Claude Code's own notes, what the flags dazzle starts it with keep from an agent (skills, commands), and plugins that no setting enables. */
const OWN = [
  /^(conf|home\/\.claude)\/(\.claude\.json.*|\.config\.json|backups|cache|debug|jobs|plans|sessions|state|themes|policy-limits\.json.*)(\/|$)/,
  /^conf\/plugins\/(cache|data|store|flagged-plugins\.json|installed_plugins(_v2)?\.json|known_marketplaces.*\.json|pending-set-aside|plugin-directory.*\.json)(\/|$)/,
  /^conf\/projects\/\.cloud-memory-backups$|\/SID(\.jsonl|\/.*)?$/,
  /(^|\/)(skills|commands|\.git|HEAD|scheduled_tasks\.json)$/,
];

test.skipIf(!process.env.DAZZLE_REAL_CLAUDE)("the installed Claude Code waits for its prompt without a sign, and reads nothing at its start that a standby is not checked for", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dazzle-real-"))), home = join(root, "home"), conf = join(root, "conf"), cwd = join(root, "up", "project");
  for (const d of [home, conf, cwd]) mkdirSync(d, { recursive: true });
  const asked: { system: unknown; tools: { name: string }[]; messages: unknown[] }[] = [];
  const model = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json().catch(() => null)) as any;
      if (!body?.tools?.some((t: any) => t.name === "Bash")) return Response.json({}, { status: 404 });
      asked.push(body);
      const usage = { input_tokens: 9, output_tokens: 1 }, message = { id: "m", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage };
      const events = [{ type: "message_start", message }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi." } }, { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage }, { type: "message_stop" }];
      return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const env = { ...claudeCode.env, PATH: process.env.PATH!, HOME: home, CLAUDE_CONFIG_DIR: conf, ANTHROPIC_BASE_URL: model.url.origin, ANTHROPIC_API_KEY: "sk-ant-none", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
  const { ask, answer, reads } = claudeCode.ahead!;

  /** True too if it rules a standby out. */
  const differs = (sessionId: string, from: string) => {
    try {
      return reads(cwd, sessionId, env) !== from;
    } catch {
      return true;
    }
  };

  /** One run. With `ahead`, it is a standby that waits before it gets its prompt. */
  const run = async (name: string, sessionId?: string, ahead = false) => {
    const cmd = claudeCode.command({ promptFile: "", sessionId, model: "claude-opus-5-5", effort: "high", permissionMode: "bypassPermissions", live: "/dev/null", slept: "/nonexistent" }).replace(/ < '[^']*'$/, "");
    const p = Bun.spawn(["/bin/sh", "-c", `exec strace -f -qq -e trace=%file -o ${root}/${name}.trace ${cmd}`], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    let out = "";
    const all = (async () => { for await (const c of p.stdout) out += new TextDecoder().decode(c); })();
    const until = async (text: string) => { while (!out.includes(text)) await Promise.race([Bun.sleep(20), p.exited.then((c) => { throw new Error(`claude ended with ${c}: ${out}`); })]); };
    if (ahead) {
      p.stdin.write(`${ask}\n`);
      p.stdin.flush();
      await until(answer);
      const calls = asked.length, last = reads(cwd, sessionId!, env);
      await Bun.sleep(3000);
      expect(asked.length).toBe(calls);
      expect(reads(cwd, sessionId!, env)).toBe(last);
      expect(out).not.toContain('"init"');
    }
    p.stdin.write(`${claudeCode.push!.line("hello")}\n`);
    p.stdin.flush();
    await until('"type":"result"');
    p.stdin.end();
    await Promise.all([p.exited, all]);
    return JSON.parse(out.split("\n").find((l) => l.includes('"subtype":"init"'))!) as { session_id: string; claude_code_version: string };
  };

  try {
    const { session_id, claude_code_version } = await run("first");
    TESTED.push(claude_code_version);
    await run("new", session_id);
    await run("standby", session_id, true);

    // Its request is what a new process would send: the session so far, then the prompt, once.
    expect(asked.length).toBe(3);
    expect(asked[2]!.system).toEqual(asked[1]!.system);
    expect(asked[2]!.tools).toEqual(asked[1]!.tools);
    expect(asked[2]!.messages.length).toBe(asked[1]!.messages.length + 2);

    // Change each file or folder it looked at, there or not. `reads` must notice, unless it is in OWN.
    const looked = new Set<string>(), missed: string[] = [];
    for (const name of ["new", "standby"]) for (const [, f] of readFileSync(join(root, `${name}.trace`), "utf8").matchAll(/"(\/[^"]+)"(?!\.)/g)) if (f!.startsWith(`${root}/`)) looked.add(f!.replace(/\/$/, ""));
    for (const f of looked) {
      const short = f.slice(root.length + 1).replaceAll(session_id, "SID");
      const folder = existsSync(f) ? statSync(f).isDirectory() : !basename(f).slice(1).includes(".") && !basename(f).startsWith(".");
      // A folder that others here are in is only passed through.
      if (short.endsWith(".trace") || OWN.some((o) => o.test(short)) || [...looked].some((x) => x.startsWith(`${f}/`))) continue;
      const before = reads(cwd, session_id, env), target = folder && !existsSync(join(f, "x")) && !/^(active_config)$/.test(basename(f)) ? join(f, "x.md") : f, old = existsSync(target) ? readFileSync(target) : undefined;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, "{ }");
      if (!differs(session_id, before)) missed.push(short);
      if (old) writeFileSync(target, old);
      else rmSync(target);
    }
    expect(looked.size).toBeGreaterThan(50);
    expect(missed).toEqual([]);
    console.log(`Claude Code ${claude_code_version} passes. It looked at ${looked.size} files and folders.`);
  } finally {
    model.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
