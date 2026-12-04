import type { ReviewPromptContext } from "./types";

/**
 * Model-facing definition of the Blocking / Non-blocking labels. The stored
 * `severity` stays P0-P2 so thresholds, markers and checks keep working; the
 * renderer shows P0/P1 as Blocking and P2 as Non-blocking.
 */
export function buildLabelsSection(
  settings: ReviewPromptContext["reviewSettings"],
  pass: "candidates" | "validator",
): string {
  if (settings?.labels !== "blocking") return "";
  return `### Finding labels: Blocking and Non-blocking

This review labels each finding Blocking or Non-blocking. These two labels replace the review skill's P0-P3 priority levels.

- **Blocking**: the change should not merge until this is fixed. A crash, exploit, data loss, or a correctness or security defect you verified with a concrete trigger path.
- **Non-blocking**: a real issue the author should look at, but the merge does not have to wait for it. A plausible bug whose trigger path you cannot fully verify from the available context, a minor bug, or a convention, maintainability or additions-auditor finding.

Where the review skill gives a rule for P0 or P1 findings, apply it to Blocking findings. Where it gives a rule for P2 or P3 findings, apply it to Non-blocking findings.${pass === "candidates" ? " Give this section to every reviewer subagent together with the review methodology." : ""}

In the output JSON, write \`"severity": "P1"\` for a Blocking finding and \`"severity": "P2"\` for a Non-blocking finding. The published review shows them as Blocking and Non-blocking.`;
}
