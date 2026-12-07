import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDisplayPreference, useDisplayPreference } from "../useDisplayPreference";

describe("useDisplayPreference", () => {
    beforeEach(() => {
        localStorage.clear();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("is off until it is turned on", () => {
        const { result } = renderHook(() => useDisplayPreference("trackDetails"));
        expect(result.current[0]).toBe(false);
        expect(readDisplayPreference("trackDetails")).toBe(false);
    });

    it("persists the choice for the next visit", () => {
        const first = renderHook(() => useDisplayPreference("trackDetails"));
        act(() => first.result.current[1](true));
        expect(first.result.current[0]).toBe(true);
        expect(localStorage.getItem("engram:display:trackDetails")).toBe("true");

        const next = renderHook(() => useDisplayPreference("trackDetails"));
        expect(next.result.current[0]).toBe(true);
    });

    it("keeps every mounted reader in step", () => {
        const setting = renderHook(() => useDisplayPreference("trackDetails"));
        const reader = renderHook(() => useDisplayPreference("trackDetails"));

        act(() => setting.result.current[1](true));
        expect(reader.result.current[0]).toBe(true);

        act(() => setting.result.current[1](false));
        expect(reader.result.current[0]).toBe(false);
    });

    it("keeps the choice for the session when localStorage is unavailable", () => {
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("quota");
        });
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
            throw new Error("denied");
        });
        const { result } = renderHook(() => useDisplayPreference("trackDetails"));
        act(() => result.current[1](true));
        expect(result.current[0]).toBe(true);
        expect(readDisplayPreference("trackDetails")).toBe(true);
        act(() => result.current[1](false));
    });
});
