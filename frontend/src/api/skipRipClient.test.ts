import { afterEach, describe, expect, it, vi } from "vitest";
import { skipRipTitle, startRip, stopRipTitle, unskipRipTitle } from "./client";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockResponse(status: number, body: string) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    statusText: "X",
    json: async () => JSON.parse(body),
    text: async () => body,
  } as unknown as Response);
}

describe("skip-rip client", () => {
  it("posts to the title's skip-rip endpoint", async () => {
    const fetchMock = mockResponse(200, '{"status":"skipped"}');
    vi.stubGlobal("fetch", fetchMock);
    await skipRipTitle(69, 382);
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/jobs/69/titles/382/skip-rip");
  });

  it("rejects with the server's reason so the card can show it (#754)", async () => {
    // A refused skip used to be swallowed: the track kept its SKIP button and
    // nothing told the user why pressing it did nothing.
    vi.stubGlobal(
      "fetch",
      mockResponse(400, '{"detail":"Title not found, not part of this job, or not skippable"}'),
    );
    await expect(skipRipTitle(69, 382)).rejects.toThrow(
      /^Title not found, not part of this job, or not skippable$/,
    );
  });

  it("does the same for un-skip", async () => {
    vi.stubGlobal("fetch", mockResponse(400, '{"detail":"already ripped"}'));
    await expect(unskipRipTitle(69, 382)).rejects.toThrow(/^already ripped$/);
  });
});

describe("stop-rip client", () => {
  it("posts to the title's stop-rip endpoint", async () => {
    const fetchMock = mockResponse(200, '{"status":"stopped","title_state":"review"}');
    vi.stubGlobal("fetch", fetchMock);
    // Where the track was left comes back, so the caller can say so.
    await expect(stopRipTitle(69, 382)).resolves.toMatchObject({ title_state: "review" });
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/jobs/69/titles/382/stop-rip");
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST" });
  });

  it("rejects with the server's reason", async () => {
    vi.stubGlobal("fetch", mockResponse(400, '{"detail":"That track is not being ripped."}'));
    await expect(stopRipTitle(69, 382)).rejects.toThrow(/^That track is not being ripped\.$/);
  });
});

describe("held rip client", () => {
  it("starts a held rip through the job's start endpoint", async () => {
    const fetchMock = mockResponse(200, '{"status":"started"}');
    vi.stubGlobal("fetch", fetchMock);
    await startRip(69);
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/jobs/69/start");
  });

  it("shows why a start was refused", async () => {
    vi.stubGlobal("fetch", mockResponse(409, '{"detail":"This disc has already been ripped."}'));
    await expect(startRip(69)).rejects.toThrow(/^This disc has already been ripped\.$/);
  });
});
