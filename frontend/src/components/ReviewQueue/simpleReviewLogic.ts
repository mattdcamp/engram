/**
 * Pure logic for the simple episode review (the `simpleReview` display
 * preference): one list of the tracks that were ripped, each needing a choice,
 * and one button that proceeds once every track has one. Kept free of React so
 * it can be unit-tested directly.
 */

import { EPISODE_CONFIG } from '../../config/constants';
import type { DiscTitle } from '../../types';
import { displayEpisodeCode, episodeParts, isMultiEpisode, isRealCode, selectionCollides } from './coverage';
import type { RosterClaim, RosterEpisode } from './types';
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
 * numbered slots otherwise. An episode another track already holds says so,
 * and so does one another disc has already put in the library. A selection
 * that is not a plain roster episode (one track holding several, or a code
 * from another season) is listed first so the picker can show it.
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
    const withHolders = (code: string, label: string, filedBy: RosterClaim[] = []): string => {
        const others = takenBy(code);
        if (others.length > 0) return `${label} (also #${others.join(', #')})`;
        // Already in the library from another disc: choosing it again would
        // file the same episode twice.
        return filedBy.length > 0 ? `${label} (in library, ${discLabel(filedBy[0])})` : label;
    };

    const choices: EpisodeChoice[] =
        episodes.length > 0
            ? episodes.map((ep) => ({
                  value: ep.episode_code,
                  label: withHolders(
                      ep.episode_code,
                      ep.name ? `${ep.episode_code} · ${ep.name}` : ep.episode_code,
                      ep.filed_by,
                  ),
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

/** What to call another disc of the show: its number, or its label without one. */
export function discLabel(claim: RosterClaim): string {
    if (claim.disc_number) return `disc ${claim.disc_number}`;
    return claim.volume_label || 'another disc';
}

/**
 * Where one episode of the season stands:
 * - `conflict`: two tracks of this disc are set to it;
 * - `again`: a track here is set to it, but it is in the library already;
 * - `here`: one track of this disc is set to it, not in the library yet;
 * - `filed`: in the library, from this disc or another;
 * - `open`: nothing has it.
 */
export type SeasonEpisodeStatus = 'conflict' | 'again' | 'here' | 'filed' | 'open';

export interface SeasonEpisodeRow {
    code: string;
    name: string;
    status: SeasonEpisodeStatus;
    /** Track numbers on this disc set to the episode and not filed yet. */
    chosenBy: number[];
    /** Track numbers on this disc that have already filed it. */
    filedHere: number[];
    /** Other discs that have already filed it. */
    filedBy: RosterClaim[];
}

export interface SeasonSummary {
    total: number;
    /** In the library already, from any disc. */
    filed: number;
    /** Set on this disc and waiting to be filed. */
    here: number;
    /** Not ripped, or not identified, yet. */
    open: number;
}

/**
 * The whole season, one row per episode, saying which track of this disc has
 * each episode and which episodes other discs have already filed.
 *
 * A ripped track's episode is its staged choice; a track already filed keeps
 * the episode it was filed as. Tracks that were not ripped or that failed hold
 * nothing. A track holding several episodes fills each of them.
 */
export function seasonEpisodeRows(
    episodes: RosterEpisode[],
    titles: DiscTitle[],
    selections: Record<number, string>,
): SeasonEpisodeRow[] {
    const chosen = new Map<string, number[]>();
    const filedHere = new Map<string, number[]>();
    const { decide, processed } = groupReviewTitles(titles);
    const claim = (target: Map<string, number[]>, code: string | null | undefined, track: number) => {
        if (!code || !isRealCode(code)) return;
        for (const part of episodeParts(code)) target.set(part, [...(target.get(part) ?? []), track]);
    };
    for (const title of decide) claim(chosen, selections[title.id], title.title_index);
    for (const title of processed) {
        if (title.state === 'completed') claim(filedHere, title.matched_episode, title.title_index);
    }

    return episodes.map((ep) => {
        const chosenBy = chosen.get(ep.episode_code) ?? [];
        const here = filedHere.get(ep.episode_code) ?? [];
        const filedBy = ep.filed_by ?? [];
        const alreadyFiled = here.length > 0 || filedBy.length > 0;
        let status: SeasonEpisodeStatus = 'open';
        if (chosenBy.length > 1) status = 'conflict';
        else if (chosenBy.length === 1) status = alreadyFiled ? 'again' : 'here';
        else if (alreadyFiled) status = 'filed';
        return {
            code: ep.episode_code,
            name: ep.name,
            status,
            chosenBy,
            filedHere: here,
            filedBy,
        };
    });
}

/** What a season row says about its episode, for the right-hand side of the row. */
export function seasonEpisodeNote(row: SeasonEpisodeRow): string {
    const tracks = (indices: number[]) => `#${indices.join(', #')}`;
    const filedFrom =
        row.filedHere.length > 0
            ? `track ${tracks(row.filedHere)}`
            : [...new Set(row.filedBy.map(discLabel))].join(', ');
    switch (row.status) {
        case 'conflict':
            return `Tracks ${tracks(row.chosenBy)}`;
        case 'again':
            return `Track ${tracks(row.chosenBy)} · already in library (${filedFrom})`;
        case 'here':
            return `Track ${tracks(row.chosenBy)}`;
        case 'filed':
            return `In library · ${filedFrom}`;
        default:
            return 'Unclaimed';
    }
}

export function seasonSummary(rows: SeasonEpisodeRow[]): SeasonSummary {
    const summary: SeasonSummary = { total: rows.length, filed: 0, here: 0, open: 0 };
    for (const row of rows) {
        if (row.status === 'filed' || row.status === 'again') summary.filed += 1;
        else if (row.status === 'open') summary.open += 1;
        else summary.here += 1;
    }
    return summary;
}
