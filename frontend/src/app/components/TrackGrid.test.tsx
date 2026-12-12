import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TrackGrid } from "./TrackGrid";
import type { Track } from "./DiscCard";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "1",
    title: "Hammers and Veils",
    duration: "43:51",
    state: "matched",
    progress: 100,
    ...overrides,
  };
}

describe("TrackGrid — provenance rendering", () => {
  it("full-file engram match: shows confidence, FULL-FILE tag, Engram icon chip, no votes", () => {
    render(
      <TrackGrid
        tracks={[
          makeTrack({
            finalMatch: "S02E18",
            finalMatchConfidence: 0.93,
            matchSource: "engram",
            matchMethod: "full_file",
          }),
        ]}
      />,
    );
    // The episode span renders "→ S02E18" as one node, so match a substring.
    expect(screen.getByText(/S02E18/)).toBeInTheDocument();
    expect(screen.getByText("93%")).toBeInTheDocument();
    expect(screen.getByText("FULL-FILE")).toBeInTheDocument();
    expect(screen.getByTestId("source-badge-engram")).toBeInTheDocument();
  });

  it("chunk-vote engram match: shows votes and no FULL-FILE tag", () => {
    render(
      <TrackGrid
        tracks={[
          makeTrack({
            title: "The Bracebridge Dinner",
            finalMatch: "S02E17",
            finalMatchConfidence: 0.71,
            finalMatchVotes: 3,
            finalMatchTargetVotes: 10,
            matchSource: "engram",
            matchMethod: "chunk_vote",
          }),
        ]}
      />,
    );
    expect(screen.getByText("71%")).toBeInTheDocument();
    expect(screen.getByText("3/10")).toBeInTheDocument();
    expect(screen.queryByText("FULL-FILE")).not.toBeInTheDocument();
  });

  it("discdb match: text chip, confidence, no method tag", () => {
    render(
      <TrackGrid
        tracks={[
          makeTrack({
            title: "Nick and Nora",
            finalMatch: "S02E05",
            finalMatchConfidence: 0.99,
            matchSource: "discdb",
          }),
        ]}
      />,
    );
    expect(screen.getByTestId("source-badge-discdb")).toBeInTheDocument();
    expect(screen.getByText("99%")).toBeInTheDocument();
    expect(screen.queryByText("FULL-FILE")).not.toBeInTheDocument();
  });

  it("matched track with missing match_source still gets an Engram chip", () => {
    render(
      <TrackGrid
        tracks={[makeTrack({ finalMatch: "S02E19", finalMatchConfidence: 0.9 })]}
      />,
    );
    expect(screen.getByTestId("source-badge-engram")).toBeInTheDocument();
  });

  it("review track with a stale match_source shows no provider chip or method tag", () => {
    render(
      <TrackGrid
        tracks={[
          makeTrack({
            title: "Run Away, Little Boy",
            state: "review",
            finalMatch: "S02E09",
            finalMatchConfidence: 0.42,
            matchSource: "engram",
            matchMethod: "full_file",
            videoResolution: "1080p",
          }),
        ]}
      />,
    );
    expect(screen.queryByTestId("source-badge-engram")).not.toBeInTheDocument();
    // The resolution chip forces the badge row to render, but no FULL-FILE tag
    // should leak onto a non-matched track.
    expect(screen.queryByText("FULL-FILE")).not.toBeInTheDocument();
  });

  it("chromaprint match: renders the engram_chromaprint icon chip with the fingerprint node", () => {
    render(
      <TrackGrid
        tracks={[
          makeTrack({
            title: "Presenting Lorelai Gilmore",
            finalMatch: "S02E06",
            finalMatchConfidence: 0.95,
            matchSource: "engram_chromaprint",
            matchMethod: "chunk_vote",
          }),
        ]}
      />,
    );
    const chip = screen.getByTestId("source-badge-engram_chromaprint");
    expect(chip).toBeInTheDocument();
    // The fingerprint variant draws a filled center node (a magenta <circle>).
    const node = chip.querySelector("circle");
    expect(node).not.toBeNull();
    expect(node!.getAttribute("fill")).toBe("#ff3d7f");
  });
});

describe("TrackGrid — skip affordance", () => {
  it("offers SKIP for a pending track", () => {
    render(
      <TrackGrid
        tracks={[makeTrack({ id: "7", state: "pending" })]}
        onSkipTrack={() => {}}
      />,
    );
    expect(screen.getByTestId("skip-track-7")).toBeInTheDocument();
  });

  it("does NOT offer SKIP for a queued track — it is already ripped to disk", () => {
    render(
      <TrackGrid
        tracks={[makeTrack({ id: "8", state: "queued" })]}
        onSkipTrack={() => {}}
      />,
    );
    expect(screen.queryByTestId("skip-track-8")).not.toBeInTheDocument();
  });

  it("still offers UN-SKIP for a skipped track", () => {
    render(
      <TrackGrid
        tracks={[makeTrack({ id: "9", state: "skipped" })]}
        onUnskipTrack={() => {}}
      />,
    );
    expect(screen.getByTestId("unskip-track-9")).toBeInTheDocument();
  });
});

describe("TrackGrid: auto-skipped short tracks", () => {
  const reason = "Short track (6m): under the 38m TMDB episode runtime";

  it("shows the reason per track and a card-level count", () => {
    render(
      <TrackGrid
        onUnskipTrack={() => {}}
        tracks={[
          makeTrack({ id: "1", state: "pending" }),
          makeTrack({ id: "2", state: "skipped", autoSkipReason: reason }),
          makeTrack({ id: "3", state: "skipped", autoSkipReason: reason }),
        ]}
      />,
    );
    expect(screen.getByTestId("auto-skip-note")).toHaveTextContent(
      "Auto-skipped 2 short tracks (extras policy: skip). Un-skip any you want ripped.",
    );
    expect(screen.getByTestId("auto-skip-reason-2")).toHaveTextContent(reason);
    expect(screen.getAllByText("AUTO-SKIPPED, WILL NOT RIP")).toHaveLength(2);
    expect(screen.getByTestId("unskip-track-2")).toBeInTheDocument();
  });

  it("manual skips get no note and keep the plain label", () => {
    render(<TrackGrid tracks={[makeTrack({ id: "1", state: "skipped" })]} />);
    expect(screen.queryByTestId("auto-skip-note")).not.toBeInTheDocument();
    expect(screen.getByText("SKIPPED, WILL NOT RIP")).toBeInTheDocument();
  });
});

describe("TrackGrid: track details preference", () => {
  const playlist = {
    fileSizeBytes: 32_265_867_264,
    chapterCount: 9,
    sourceFilename: "00802.mpls",
  };

  beforeEach(() => {
    localStorage.clear();
  });

  it("shows nothing extra until the preference is turned on", () => {
    render(
      <TrackGrid
        tracks={[
          makeTrack({
            id: "1",
            state: "pending",
            ...playlist,
            rippedBefore: [{ job_id: 16, outcome: "filed", filed_as: "S01E03" }],
          }),
        ]}
      />,
    );
    expect(screen.queryByTestId("track-facts-1")).not.toBeInTheDocument();
    expect(screen.queryByTestId("track-before-1")).not.toBeInTheDocument();
  });

  it("shows no language boxes until the preference is turned on", () => {
    render(<TrackGrid tracks={[makeTrack({ id: "1", state: "pending", audioLanguages: ["en", "fr"] })]} />);
    expect(screen.queryByTestId("track-languages-1")).not.toBeInTheDocument();
  });

  describe("turned on", () => {
    beforeEach(() => {
      localStorage.setItem("engram:display:trackDetails", "true");
    });

    it("shows size, chapters and source while the track is still to be ripped", () => {
      render(
        <TrackGrid
          tracks={[
            makeTrack({ id: "1", state: "pending", ...playlist }),
            // The bare clip of the same episode: no chapters to show
            makeTrack({
              id: "5",
              state: "skipped",
              fileSizeBytes: 32_265_867_264,
              sourceFilename: "00047.m2ts",
            }),
          ]}
        />,
      );
      expect(screen.getByTestId("track-facts-1")).toHaveTextContent(
        "30.0 GB · 9 chapters · 00802.mpls",
      );
      expect(screen.getByTestId("track-facts-5")).toHaveTextContent("30.0 GB · 00047.m2ts");
    });

    it("leaves a ripped track to its filename and match", () => {
      render(<TrackGrid tracks={[makeTrack({ id: "1", state: "matched", ...playlist })]} />);
      expect(screen.queryByTestId("track-facts-1")).not.toBeInTheDocument();
    });

    it("renders no empty line when the scan gave nothing", () => {
      render(<TrackGrid tracks={[makeTrack({ id: "1", state: "pending" })]} />);
      expect(screen.queryByTestId("track-facts-1")).not.toBeInTheDocument();
      expect(screen.queryByTestId("track-before-1")).not.toBeInTheDocument();
    });

    it("says what became of the track the earlier times the disc was ripped", () => {
      render(
        <TrackGrid
          tracks={[
            makeTrack({
              id: "1",
              state: "pending",
              ...playlist,
              rippedBefore: [
                { job_id: 19, outcome: "skipped" },
                { job_id: 16, outcome: "filed", filed_as: "S01E03" },
              ],
            }),
            makeTrack({ id: "2", state: "skipped", rippedBefore: [{ job_id: 19, outcome: "did_not_rip" }] }),
          ]}
        />,
      );
      expect(screen.getByTestId("track-before-1")).toHaveTextContent("In library as S01E03 (job 16)");
      expect(screen.getByTestId("track-before-1")).toHaveAttribute("data-tone", "filed");
      expect(screen.getByTestId("track-before-1")).toHaveAttribute(
        "title",
        "job 19: skipped\njob 16: in library as S01E03",
      );
      expect(screen.getByTestId("track-before-2")).toHaveTextContent(/^Last time: did not rip/);
      expect(screen.getByTestId("track-before-2")).toHaveAttribute("data-tone", "failed");
    });

    it("leaves the earlier rips off a track once it is being ripped", () => {
      render(
        <TrackGrid
          tracks={[makeTrack({ id: "1", state: "ripping", rippedBefore: [{ job_id: 16, outcome: "skipped" }] })]}
        />,
      );
      expect(screen.queryByTestId("track-before-1")).not.toBeInTheDocument();
    });

    it("shows one box per audio language, in disc order", () => {
      render(
        <TrackGrid
          tracks={[
            makeTrack({ id: "1", state: "pending", videoResolution: "1080p", audioLanguages: ["en", "fr"] }),
            makeTrack({ id: "2", state: "ripping", audioLanguages: ["es"] }),
            makeTrack({ id: "3", state: "pending" }),
          ]}
        />,
      );
      const boxes = screen.getByTestId("track-languages-1");
      expect(Array.from(boxes.children).map((b) => b.textContent)).toEqual(["EN", "FR"]);
      expect(boxes).toHaveAttribute("title", "Audio: English, French");
      // Still there while the track rips
      expect(screen.getByTestId("track-languages-2")).toHaveTextContent("ES");
      expect(screen.queryByTestId("track-languages-3")).not.toBeInTheDocument();
    });
  });
});

describe("TrackGrid: auto-skipped duplicate tracks", () => {
  const duplicate = (id: string, of: number, source: string) =>
    makeTrack({
      id,
      state: "skipped",
      autoSkipReason: `Same video as title ${of} (${source})`,
      duplicateOf: of,
    });

  it("counts duplicates apart from short tracks", () => {
    render(
      <TrackGrid
        onUnskipTrack={() => {}}
        tracks={[
          makeTrack({ id: "1", state: "pending" }),
          makeTrack({ id: "3", state: "skipped", autoSkipReason: "Short track (4m)" }),
          duplicate("5", 1, "00802.mpls"),
          duplicate("6", 4, "00800.mpls"),
        ]}
      />,
    );
    expect(screen.getByTestId("auto-skip-note")).toHaveTextContent(
      "Auto-skipped 1 short track (extras policy: skip) and 2 duplicate tracks " +
        "(same video as another track). Un-skip any you want ripped.",
    );
    expect(screen.getByTestId("auto-skip-reason-5")).toHaveTextContent(
      "Same video as title 1 (00802.mpls)",
    );
    expect(screen.getByTestId("unskip-track-5")).toBeInTheDocument();
  });

  it("does not blame the extras policy when only duplicates were skipped", () => {
    render(<TrackGrid tracks={[duplicate("5", 1, "00802.mpls")]} />);
    expect(screen.getByTestId("auto-skip-note")).toHaveTextContent(
      "Auto-skipped 1 duplicate track (same video as another track).",
    );
    expect(screen.getByTestId("auto-skip-note")).not.toHaveTextContent("extras policy");
  });
});

describe("TrackGrid: language versions of a film", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  const versions = [
    makeTrack({ id: "0", state: "pending", versionRole: "alternate", alternateOf: 4 }),
    makeTrack({ id: "4", state: "pending", versionRole: "original" }),
    makeTrack({ id: "2", state: "pending" }),
  ];

  it("marks the likely original and its alternates with Track details on", () => {
    localStorage.setItem("engram:display:trackDetails", "true");
    render(<TrackGrid tracks={versions} />);
    expect(screen.getByTestId("track-version-4")).toHaveTextContent("LIKELY ORIGINAL");
    expect(screen.getByTestId("track-version-0")).toHaveTextContent("ALT VERSION");
    expect(screen.getByTestId("track-version-0")).toHaveAttribute(
      "title",
      expect.stringContaining("Alternate version of title 4, likely localized"),
    );
    expect(screen.queryByTestId("track-version-2")).not.toBeInTheDocument();
  });

  it("stays out of the way with Track details off", () => {
    render(<TrackGrid tracks={versions} />);
    expect(screen.queryByTestId("track-version-4")).not.toBeInTheDocument();
    expect(screen.queryByTestId("track-version-0")).not.toBeInTheDocument();
  });

  it("counts auto-skipped alternates apart from short and duplicate tracks", () => {
    render(
      <TrackGrid
        onUnskipTrack={() => {}}
        tracks={[
          makeTrack({ id: "4", state: "pending" }),
          makeTrack({ id: "2", state: "skipped", autoSkipReason: "Short track (2m)" }),
          makeTrack({
            id: "5",
            state: "skipped",
            autoSkipReason: "Same video as title 4 (00800.mpls)",
            duplicateOf: 4,
          }),
          makeTrack({
            id: "0",
            state: "skipped",
            autoSkipReason: "Alternate version of title 4 (00800.mpls), likely localized",
            autoSkippedAlternateOf: 4,
          }),
          makeTrack({
            id: "1",
            state: "skipped",
            autoSkipReason: "Alternate version of title 4 (00800.mpls), likely localized",
            autoSkippedAlternateOf: 4,
          }),
        ]}
      />,
    );
    expect(screen.getByTestId("auto-skip-note")).toHaveTextContent(
      "Auto-skipped 1 short track (extras policy: skip), 1 duplicate track (same video as " +
        "another track) and 2 alternate versions (likely localized).",
    );
    expect(screen.getByTestId("auto-skip-reason-0")).toHaveTextContent(
      "Alternate version of title 4 (00800.mpls), likely localized",
    );
  });
});

describe("TrackGrid: stopping the track being ripped", () => {
  it("offers STOP only on the ripping track", () => {
    render(
      <TrackGrid
        tracks={[
          makeTrack({ id: "1", state: "matched" }),
          makeTrack({ id: "2", state: "ripping" }),
          makeTrack({ id: "3", state: "pending" }),
        ]}
        onStopTrack={() => {}}
      />,
    );
    expect(screen.getByTestId("stop-track-2")).toBeInTheDocument();
    expect(screen.queryByTestId("stop-track-1")).not.toBeInTheDocument();
    expect(screen.queryByTestId("stop-track-3")).not.toBeInTheDocument();
  });

  it("hides STOP when no handler is given", () => {
    render(<TrackGrid tracks={[makeTrack({ id: "2", state: "ripping" })]} />);
    expect(screen.queryByTestId("stop-track-2")).not.toBeInTheDocument();
  });

  it("takes two clicks, because a stop discards what was ripped of the track", () => {
    const onStop = vi.fn();
    render(
      <TrackGrid tracks={[makeTrack({ id: "2", state: "ripping" })]} onStopTrack={onStop} />,
    );
    const button = screen.getByTestId("stop-track-2");

    fireEvent.click(button);
    expect(onStop).not.toHaveBeenCalled();
    expect(button).toHaveAttribute("data-armed", "true");
    expect(button).toHaveTextContent("DISCARD?");

    fireEvent.click(button);
    expect(onStop).toHaveBeenCalledExactlyOnceWith(2);
    expect(button).toHaveAttribute("data-armed", "false");
  });

  it("disarms when the second click does not come", () => {
    vi.useFakeTimers();
    try {
      const onStop = vi.fn();
      render(
        <TrackGrid tracks={[makeTrack({ id: "2", state: "ripping" })]} onStopTrack={onStop} />,
      );
      const button = screen.getByTestId("stop-track-2");
      fireEvent.click(button);
      expect(button).toHaveAttribute("data-armed", "true");

      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(button).toHaveAttribute("data-armed", "false");
      expect(onStop).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("TrackGrid: a track stopped while it was ripping", () => {
  it("offers no UN-SKIP, because the rip has already moved past it", () => {
    render(
      <TrackGrid
        tracks={[
          makeTrack({ id: "4", state: "skipped", stoppedMidRip: true }),
          makeTrack({ id: "5", state: "skipped" }),
        ]}
        onUnskipTrack={() => {}}
      />,
    );
    expect(screen.queryByTestId("unskip-track-4")).not.toBeInTheDocument();
    expect(screen.getByText("STOPPED, NOT RIPPED")).toBeInTheDocument();
    // One skipped while queued keeps it.
    expect(screen.getByTestId("unskip-track-5")).toBeInTheDocument();
  });
});

describe("TrackGrid — live transcription and AI progress", () => {
  it("names the step in place of MATCHING while a matching track transcribes", () => {
    render(
      <TrackGrid
        tracks={[
          makeTrack({
            state: "matching",
            progress: 40,
            activity: { phase: "transcribing", percent: 37, phase_elapsed_seconds: 4, source: "matching" },
          }),
        ]}
      />,
    );
    expect(screen.getByTestId("title-activity")).toHaveTextContent("Transcribing 37%");
    expect(screen.queryByText("MATCHING")).not.toBeInTheDocument();
  });

  it("shows an AI request on a track outside matching", () => {
    render(
      <TrackGrid
        tracks={[
          makeTrack({
            state: "review",
            activity: { phase: "asking_ai", percent: null, phase_elapsed_seconds: 7, source: "ai_check" },
          }),
        ]}
      />,
    );
    expect(screen.getByTestId("title-activity")).toHaveTextContent("Asking AI");
  });

  it("shows no step when the track is idle", () => {
    render(<TrackGrid tracks={[makeTrack({ state: "matching", progress: 40 })]} />);
    expect(screen.queryByTestId("title-activity")).not.toBeInTheDocument();
  });
});
