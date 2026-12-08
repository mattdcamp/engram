import { describe, expect, it } from "vitest";
import type { PriorRip } from "../../types";
import { priorRipNote } from "./priorRips";

const rip = (job_id: number, outcome: PriorRip["outcome"], filed_as: string | null = null): PriorRip => ({
  job_id,
  outcome,
  filed_as,
});

describe("priorRipNote", () => {
  it("says nothing for a track this disc never ripped", () => {
    expect(priorRipNote(undefined)).toBeNull();
    expect(priorRipNote([])).toBeNull();
  });

  it("names what a track was filed as", () => {
    expect(priorRipNote([rip(16, "filed", "S01E02")])).toMatchObject({
      text: "In library as S01E02 (job 16)",
      tone: "filed",
    });
    expect(priorRipNote([rip(5, "extra", "Deleted Scenes")])?.text).toBe(
      "In library as extra Deleted Scenes (job 5)",
    );
  });

  it("puts a copy in the library ahead of a newer rip that went nowhere", () => {
    const note = priorRipNote([rip(19, "skipped"), rip(18, "unfinished"), rip(16, "filed", "S01E03")]);
    expect(note?.text).toBe("In library as S01E03 (job 16)");
    expect(note?.detail).toBe(
      "job 19: skipped\njob 18: not filed (job cancelled or failed)\njob 16: in library as S01E03",
    );
  });

  it("otherwise reports the newest rip, and marks one that did not rip", () => {
    expect(priorRipNote([rip(28, "did_not_rip"), rip(27, "did_not_rip")])).toMatchObject({
      text: "Last time: did not rip (read error or stall) (job 28)",
      tone: "failed",
    });
    expect(priorRipNote([rip(28, "skipped")])).toMatchObject({
      text: "Last time: skipped (job 28)",
      tone: "other",
    });
    expect(priorRipNote([rip(25, "in_review")])?.text).toBe("Last time: waiting in review (job 25)");
    expect(priorRipNote([rip(16, "discarded")])?.text).toBe("Last time: ripped, then discarded (job 16)");
  });
});
