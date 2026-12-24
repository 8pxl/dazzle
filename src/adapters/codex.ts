// Codex CLI, headless: `codex exec --json`, prompt on stdin. Written from Codex's documented
// behaviour and not yet run against a real Codex install.
import { shq } from "../dir";
import type { Adapter } from "./index";

export const codex: Adapter = {
  command: (o) =>
    [
      "codex", "exec", "--json", "--skip-git-repo-check",
      ...(o.permissionMode === "bypassPermissions" ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--full-auto"]),
      ...(o.model ? ["--model", o.model] : []),
      ...(o.effort ? ["-c", `model_reasoning_effort=${o.effort === "max" ? "xhigh" : o.effort}`] : []),
      ...(o.sessionId ? ["resume", o.sessionId] : []),
      "-", // read the prompt from stdin
    ]
      .map(shq)
      .join(" ") + ` < ${shq(o.promptFile)}`,
  parse(line) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return line.trim() ? { text: line } : null;
    }
    if (e.type === "thread.started") return { sessionId: e.thread_id };
    if (e.type === "turn.completed") {
      const u = e.usage ?? {};
      return { tokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0) }; // Codex reports no dollar cost
    }
    if (e.type === "turn.failed" || e.type === "error") return { text: `(error) ${e.error?.message ?? e.message ?? line}` };
    if (e.type === "item.completed" && e.item) {
      const i = e.item;
      if (i.type === "agent_message") return { text: i.text };
      if (i.type === "reasoning") return { text: `(thinking) ${i.text}` };
      if (i.type === "command_execution") return { text: `$ ${i.command}\n${String(i.aggregated_output ?? "").replace(/^/gm, "    ")}` };
      return { text: `[${i.type}] ${JSON.stringify(i)}` };
    }
    return null;
  },
};
