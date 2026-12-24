// The built-in templates, embedded so the compiled binary carries them.
import blankGoal from "../templates/blank/GOAL.md" with { type: "text" };
import blankToml from "../templates/blank/dazzle.toml" with { type: "text" };

export const TEMPLATES: Record<string, Record<string, string>> = {
  blank: { "dazzle.toml": blankToml, "GOAL.md": blankGoal },
};
