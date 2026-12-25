// Any CLI as a harness: `command = "mytool --prompt-file {prompt_file}"` in the formula.
// Placeholders: {prompt_file}, {model}, {session_id} (empty unless resuming). The prompt is also on stdin.
// If the tool prints JSON lines, the keys session_id, usd, tokens, context and text are understood.
import { fail, shq } from "../dir";
import type { Adapter } from "./index";

export const command: Adapter = {
  command(o) {
    if (!o.command) fail('the "command" harness needs command = "..." in the formula');
    const fill: Record<string, string> = { prompt_file: shq(o.promptFile), model: shq(o.model ?? ""), session_id: shq(o.sessionId ?? "") };
    return `${o.command!.replace(/\{(prompt_file|model|session_id)\}/g, (_, k) => fill[k]!)} < ${shq(o.promptFile)}`;
  },
  parse(line) {
    if (!line.trim()) return null;
    try {
      const e = JSON.parse(line);
      if (e && typeof e === "object") return { sessionId: e.session_id, usd: e.usd, tokens: e.tokens, context: e.context, text: e.text ?? line };
    } catch {}
    return { text: line };
  },
};
