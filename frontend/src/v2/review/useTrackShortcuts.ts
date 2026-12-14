import type { ReviewTrack } from '../api/queries';
import type { Command } from '../commands/types';
import type { Code } from './decisions';
import { useReviewShortcuts } from './shortcuts';

/** The open card's track tick boxes that can be reached now (not inside a folded group), in page order. */
function tickBoxes(jobId: number): HTMLInputElement[] {
    const panel = document.querySelector(`[data-panel="${jobId}"]`);
    if (!panel) return [];
    return Array.from(panel.querySelectorAll<HTMLInputElement>('[data-track] input[type="checkbox"]')).filter(
        (box) => !box.disabled && !box.closest('details:not([open])'),
    );
}

/** The track row that has focus in the open card, if any. */
function focusedRow(jobId: number): HTMLElement | null {
    const active = document.activeElement;
    if (!(active instanceof Element)) return null;
    const row = active.closest<HTMLElement>('[data-track]');
    return row && row.closest(`[data-panel="${jobId}"]`) ? row : null;
}

/**
 * The review card's track keys: move between the tracks that can be decided
 * (focus goes to the track's tick box, so the current track is the one with
 * focus), tick it, give it the best guess, make it an extra or discard it,
 * jump into its episode picker, and Ctrl/Cmd+Enter for the card's one main
 * button. Choices made here are only staged, as with the pickers; nothing
 * reaches the library until the main button runs, as a click would run it.
 */
export function useTrackShortcuts({
    jobId,
    tracks,
    primary,
    onTick,
    onCode,
    onGuess,
}: {
    jobId: number;
    /** The tracks that can be decided on this card. */
    tracks: ReviewTrack[];
    /** The card's main buttons: the key runs one only when there is exactly one. */
    primary: Command[];
    onTick: (track: ReviewTrack) => void;
    onCode: (track: ReviewTrack, code: Code) => void;
    onGuess: (track: ReviewTrack) => void;
}): void {
    useReviewShortcuts(['track', 'tick', 'guess', 'extra', 'discard', 'picker', 'primary'], (shortcut) => {
        if (shortcut.type === 'primary') {
            const [only] = primary;
            if (primary.length === 1 && only.enabled !== false && !only.busy) only.perform();
            return;
        }
        if (shortcut.type === 'track') {
            const boxes = tickBoxes(jobId);
            if (boxes.length === 0) return;
            const row = focusedRow(jobId);
            const at = row ? boxes.findIndex((box) => row.contains(box)) : -1;
            const next = at < 0 ? (shortcut.step === 1 ? 0 : boxes.length - 1) : Math.min(boxes.length - 1, Math.max(0, at + shortcut.step));
            boxes[next].focus();
            boxes[next].scrollIntoView?.({ block: 'nearest' });
            return;
        }
        const row = focusedRow(jobId);
        const track = row ? tracks.find((t) => String(t.title_index) === row.dataset.track) : undefined;
        if (!row || !track) return;
        switch (shortcut.type) {
            case 'tick':
                onTick(track);
                return;
            case 'guess':
                onGuess(track);
                return;
            case 'extra':
                onCode(track, 'extra');
                return;
            case 'discard':
                onCode(track, 'skip');
                return;
            case 'picker':
                row.querySelector<HTMLElement>('[role="combobox"], input:not([type="checkbox"])')?.focus();
                return;
        }
    });
}
