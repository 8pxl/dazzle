// The built-in templates, embedded so the compiled binary carries them.
import blankGoal from "../templates/blank/GOAL.md" with { type: "text" };
import blankToml from "../templates/blank/dazzle.toml" with { type: "text" };
import opsGoal from "../templates/personal-ops/GOAL.md" with { type: "text" };
import opsToml from "../templates/personal-ops/dazzle.toml" with { type: "text" };
import opsChief from "../templates/personal-ops/personas/chief-of-staff.md" with { type: "text" };
import researchGoal from "../templates/research/GOAL.md" with { type: "text" };
import researchToml from "../templates/research/dazzle.toml" with { type: "text" };
import researchLead from "../templates/research/personas/lead.md" with { type: "text" };
import researcher from "../templates/research/personas/researcher.md" with { type: "text" };
import skeptic from "../templates/research/personas/skeptic.md" with { type: "text" };
import softwareGoal from "../templates/software-team/GOAL.md" with { type: "text" };
import softwareToml from "../templates/software-team/dazzle.toml" with { type: "text" };
import builder from "../templates/software-team/personas/builder.md" with { type: "text" };
import softwareLead from "../templates/software-team/personas/lead.md" with { type: "text" };
import reviewer from "../templates/software-team/personas/reviewer.md" with { type: "text" };

export const TEMPLATES: Record<string, Record<string, string>> = {
  blank: { "dazzle.toml": blankToml, "GOAL.md": blankGoal },
  "software-team": { "dazzle.toml": softwareToml, "GOAL.md": softwareGoal, "personas/lead.md": softwareLead, "personas/builder.md": builder, "personas/reviewer.md": reviewer },
  research: { "dazzle.toml": researchToml, "GOAL.md": researchGoal, "personas/lead.md": researchLead, "personas/researcher.md": researcher, "personas/skeptic.md": skeptic },
  "personal-ops": { "dazzle.toml": opsToml, "GOAL.md": opsGoal, "personas/chief-of-staff.md": opsChief },
};
