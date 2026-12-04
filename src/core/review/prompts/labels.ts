import type { ReviewPass } from "../../../utils/review-session-tag";
import type { ReviewPromptContext } from "./types";

/**
 * Model-facing definition of the Blocking / Non-blocking labels. The stored
 * priority stays P0-P2 so thresholds, markers and checks keep working; the
 * renderer shows P0/P1 as Blocking and P2 as Non-blocking.
 */
export function buildLabelsSection(
  settings: ReviewPromptContext["reviewSettings"],
  pass: ReviewPass,
): string {
  if (settings?.labels !== "blocking") return "";
  return `### Finding labels: Blocking and Non-blocking

The published review labels each finding Blocking or Non-blocking instead of P0, P1 or P2.

- **Blocking**: the change should not merge until this is fixed. A crash, exploit, data loss, or a correctness or security defect you verified with a concrete trigger path.
- **Non-blocking**: a real issue the author should look at, but the merge does not have to wait for it. A plausible bug whose trigger path you cannot fully verify from the available context, a minor bug, or a convention, maintainability or additions-auditor finding.

Where the review skill gives a rule for P0 or P1 findings, apply it to Blocking findings. Where it gives a rule for P2 or P3 findings, apply it to Non-blocking findings.${pass === "candidates" ? " Give this section to every reviewer subagent together with the review methodology." : ""}

Keep writing the priority the output format asks for: P0 for a Blocking finding that meets the P0 bar, P1 for any other Blocking finding, and P2 for a Non-blocking finding. Severity thresholds and checks read that priority; the published review shows it as Blocking or Non-blocking.`;
}
