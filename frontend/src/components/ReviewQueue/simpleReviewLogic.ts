/**
 * Pure logic for the simple episode review (the `simpleReview` display
 * preference): one list of the tracks that were ripped, each needing a choice,
 * and one button that proceeds once every track has one. Kept free of React so
 * it can be unit-tested directly.
 */

import { EPISODE_CONFIG } from '../../config/constants';
import type { DiscTitle } from '../../types';
import { displayEpisodeCode, isMultiEpisode, isRealCode, selectionCollides } from './coverage';
import type { RosterEpisode } from './types';
import { generateEpisodeOptions } from './utils';

export interface SimpleReviewGroups {
    /** Ripped tracks: each needs a choice before the disc can be filed. */
    decide: DiscTitle[];
    /** Tracks skipped before or during the rip. There is no file to decide on. */
    notRipped: DiscTitle[];
    /**
     * Tracks that failed by themselves (a rip that left no file, say). Nothing
     * waits on them, but they are missing from the library, so they are shown.
     */
    failed: DiscTitle[];
    /** Tracks already filed or discarded. */
    processed: DiscTitle[];
}

/** The server's code for a track the user chose to discard. */
const DISCARDED = 'skip';

/**
 * Sort a job's titles into the three groups the simple review shows. "Not
 * ripped" is exactly the state the server leaves out when it counts what is
 * still unresolved (`TitleState.SKIPPED`), so the list asks for a choice on the
 * same tracks the server waits for.
 */
export function groupReviewTitles(titles: DiscTitle[]): SimpleReviewGroups {
    const groups: SimpleReviewGroups = { decide: [], notRipped: [], failed: [], processed: [] };
    for (const title of titles) {
        if (title.state === 'skipped') groups.notRipped.push(title);
        else if (title.state === 'completed') groups.processed.push(title);
        // A discarded track ends in the same state as one that failed; only
        // the second is news to the user.
        else if (title.state === 'failed')
            (title.matched_episode === DISCARDED ? groups.processed : groups.failed).push(title);
        else groups.decide.push(title);
    }
    return groups;
}

/**
 * Why a track failed, in the server's words, from its `match_details`. Null
 * when the server gave no reason.
 */
export function failureReason(matchDetails: DiscTitle['match_details']): string | null {
    if (!matchDetails) return null;
    let details: unknown = matchDetails;
    if (typeof matchDetails === 'string') {
        try {
            details = JSON.parse(matchDetails);
        } catch {
            return null;
        }
    }
    if (!details || typeof details !== 'object') return null;
    const { message, reason } = details as { message?: unknown; reason?: unknown };
    if (typeof message === 'string' && message) return message;
    if (typeof reason === 'string' && reason) return reason;
    return null;
}

export type RowStatus = 'todo' | 'conflict' | 'done';

/** Where one ripped track stands: nothing chosen, chosen twice, or settled. */
export function rowStatus(selection: string | undefined, collisions: Set<string>): RowStatus {
    if (!selection) return 'todo';
    return selectionCollides(selection, collisions) ? 'conflict' : 'done';
}

export interface ProceedState {
    /** Ripped tracks with nothing chosen yet. */
    remaining: number;
    /** Ripped tracks whose episode another track also claims. */
    conflicts: number;
    /** Every ripped track has a choice and no two share an episode. */
    ready: boolean;
}

export function proceedState(
    decide: DiscTitle[],
    selections: Record<number, string>,
    collisions: Set<string>,
): ProceedState {
    let remaining = 0;
    let conflicts = 0;
    for (const title of decide) {
        const status = rowStatus(selections[title.id], collisions);
        if (status === 'todo') remaining += 1;
        else if (status === 'conflict') conflicts += 1;
    }
    return { remaining, conflicts, ready: decide.length > 0 && remaining === 0 && conflicts === 0 };
}

/** What the one button says for a given state. */
export function proceedLabel(state: ProceedState, trackCount: number): string {
    if (trackCount === 0) return 'Nothing to file';
    if (state.remaining > 0) return `Choose ${state.remaining} more`;
    if (state.conflicts > 0) return 'Fix the conflict';
    return 'Proceed';
}

export const CHOICE_EXTRA = 'extra';
export const CHOICE_DISCARD = 'discard';

/**
 * The picker's value for a track's staged selection. The page stores a discard
 * as the server's `skip` code; the picker calls it what the user chose.
 */
export function choiceValue(selection: string | undefined): string {
    if (!selection) return '';
    return selection === 'skip' ? CHOICE_DISCARD : selection;
}

export interface EpisodeChoice {
    value: string;
    label: string;
}

/**
 * The episodes a track can be given: the season's roster when there is one,
 * numbered slots otherwise. An episode another track already holds says so. A
 * selection that is not a plain roster episode (one track holding several, or
 * a code from another season) is listed first so the picker can show it.
 */
export function episodeChoices({
    episodes,
    season,
    selection,
    takenBy,
}: {
    episodes: RosterEpisode[];
    season: number;
    selection: string | undefined;
    /** Track numbers (title_index) of the other tracks holding an episode. */
    takenBy: (code: string) => number[];
}): EpisodeChoice[] {
    const withHolders = (code: string, label: string): string => {
        const others = takenBy(code);
        return others.length > 0 ? `${label} (also #${others.join(', #')})` : label;
    };

    const choices: EpisodeChoice[] =
        episodes.length > 0
            ? episodes.map((ep) => ({
                  value: ep.episode_code,
                  label: withHolders(ep.episode_code, ep.name ? `${ep.episode_code} · ${ep.name}` : ep.episode_code),
              }))
            : generateEpisodeOptions(season, EPISODE_CONFIG.DEFAULT_EPISODES_PER_SEASON).map((code) => ({
                  value: code,
                  label: withHolders(code, code),
              }));

    if (selection && isRealCode(selection) && !choices.some((c) => c.value === selection)) {
        const shown = displayEpisodeCode(selection);
        choices.unshift({
            value: selection,
            label: isMultiEpisode(selection) ? `${shown} · several episodes` : shown,
        });
    }
    return choices;
}
