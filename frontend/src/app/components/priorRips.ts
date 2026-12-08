import type { PriorRip } from "../../types";

export type PriorRipTone = "filed" | "failed" | "other";

export interface PriorRipNote {
  /** One line for the track card. */
  text: string;
  tone: PriorRipTone;
  /** Every earlier rip, one per line, for the line's tooltip. */
  detail: string;
}

const job = (rip: PriorRip) => `job ${rip.job_id}`;

function describe(rip: PriorRip): string {
  switch (rip.outcome) {
    case "filed":
      return rip.filed_as ? `in library as ${rip.filed_as}` : "in library";
    case "extra":
      return rip.filed_as ? `in library as extra ${rip.filed_as}` : "in library as an extra";
    case "skipped":
      return "skipped";
    case "discarded":
      return "ripped, then discarded";
    case "did_not_rip":
      return "did not rip (read error or stall)";
    case "in_review":
      return "waiting in review";
    default:
      return "not filed (job cancelled or failed)";
  }
}

/**
 * What to say on a track card about the same track's earlier rips of this disc
 * (newest first, as the server sends them). A copy in the library is what
 * matters most when deciding whether to rip a track again, so it wins over a
 * newer rip that went nowhere; otherwise the newest rip speaks.
 */
export function priorRipNote(rips: PriorRip[] | undefined): PriorRipNote | null {
  if (!rips || rips.length === 0) return null;
  const detail = rips.map((rip) => `${job(rip)}: ${describe(rip)}`).join("\n");
  const inLibrary = rips.find((rip) => rip.outcome === "filed" || rip.outcome === "extra");
  if (inLibrary) {
    const label = describe(inLibrary);
    return {
      text: `${label.charAt(0).toUpperCase()}${label.slice(1)} (${job(inLibrary)})`,
      tone: "filed",
      detail,
    };
  }
  const last = rips[0];
  return {
    text: `Last time: ${describe(last)} (${job(last)})`,
    tone: last.outcome === "did_not_rip" ? "failed" : "other",
    detail,
  };
}
