import { useCallback, useEffect, useState } from "react";

/**
 * Optional display choices, each off until someone turns it on:
 *   - trackDetails: size, chapter count and source playlist or clip on a
 *     track that has not been ripped yet.
 *   - plainInterface: solid panels and bars, no background texture or
 *     animation, no dashboard side panel (see usePlainInterfaceRoot).
 *   - simpleReview: the TV review page as one list of the ripped tracks, each
 *     with a single picker, and one button that proceeds once every track has
 *     a choice (see SimpleReview).
 */
export type DisplayPreference = "trackDetails" | "plainInterface" | "simpleReview";

const STORAGE_PREFIX = "engram:display:";
// Fired on `window` when a preference changes, so every mounted reader in the
// tab follows at once. `storage` events only reach other tabs.
const CHANGE_EVENT = "engram:display-preference-changed";

// Used only when localStorage is unavailable (private browsing, quota): the
// choice then lasts for the session instead of being lost on the next read.
const memoryFallback = new Map<DisplayPreference, boolean>();

/** The stored choice for `name`; off when nothing is stored. */
export function readDisplayPreference(name: DisplayPreference): boolean {
  try {
    return localStorage.getItem(STORAGE_PREFIX + name) === "true";
  } catch {
    return memoryFallback.get(name) ?? false;
  }
}

/**
 * A per-browser display preference, persisted in localStorage. Like the
 * Background Animation setting it describes the browser showing the page, not
 * the server, so it does not go through AppConfig.
 */
export function useDisplayPreference(name: DisplayPreference): [boolean, (enabled: boolean) => void] {
  const [enabled, setEnabledState] = useState<boolean>(() => readDisplayPreference(name));

  useEffect(() => {
    const onChange = () => setEnabledState(readDisplayPreference(name));
    window.addEventListener(CHANGE_EVENT, onChange);
    return () => window.removeEventListener(CHANGE_EVENT, onChange);
  }, [name]);

  const setEnabled = useCallback(
    (next: boolean) => {
      setEnabledState(next);
      try {
        localStorage.setItem(STORAGE_PREFIX + name, String(next));
      } catch {
        memoryFallback.set(name, next);
      }
      window.dispatchEvent(new Event(CHANGE_EVENT));
    },
    [name],
  );

  return [enabled, setEnabled];
}

/** Attribute on <html> while the plain interface is on. theme.css keys its
 *  plain-interface rules on it, so they reach every page and dialog. */
export const PLAIN_INTERFACE_ATTRIBUTE = "data-sv-plain";

/**
 * Mirror the plainInterface preference onto <html>. Mount once, at the root of
 * the app. Components whose markup changes (not only their colours) read the
 * preference themselves with useDisplayPreference.
 */
export function usePlainInterfaceRoot(): void {
  const [plain] = useDisplayPreference("plainInterface");
  useEffect(() => {
    document.documentElement.toggleAttribute(PLAIN_INTERFACE_ATTRIBUTE, plain);
    return () => document.documentElement.removeAttribute(PLAIN_INTERFACE_ATTRIBUTE);
  }, [plain]);
}
