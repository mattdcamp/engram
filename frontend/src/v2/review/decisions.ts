import type { ReviewPlan, ReviewTrack } from '../api/queries';
import { plural } from '../format';
import { episodeParts } from './episodeCodes';

/** A review decision for one track: an episode code, `extra`, or `skip` (discard the rip). */
export type Code = string;

/** The reviewer's choices so far, by title id. Unsaved until the action runs. */
export type Choices = ReadonlyMap<number, Code>;

/**
 * What to do when a track's episode is already in the library: replace the
 * copy there, keep both, or skip this one (the library keeps its copy and the
 * rip is discarded).
 */
export type Resolution = 'overwrite' | 'rename' | 'skip';
export type Resolutions = ReadonlyMap<number, Resolution>;

/**
 * A duplicate is skipped unless the reviewer says otherwise. It is still only
 * a choice on the page: nothing happens until the action is pressed.
 */
export const DEFAULT_RESOLUTION: Resolution = 'skip';

/**
 * Whether a file is already where a track's choice would put it, by title id,
 * from the destination preview. A track that is missing isn't known yet.
 */
export type InLibrary = ReadonlyMap<number, boolean>;

export const isEpisode = (code: Code | null | undefined): code is Code => !!code && /^S\d+E\d+/i.test(code);

/** What the server suggests for a track, or null when it needs you to choose. */
export function suggestedCode(track: ReviewTrack): Code | null {
    switch (track.suggested_action) {
        case 'keep':
        case 'resolve':
            return isEpisode(track.matched_episode) ? track.matched_episode : null;
        case 'extra':
            return 'extra';
        case 'discard':
            return 'skip';
        case 'assign':
            // Two tracks matched to one episode: each keeps its match, shown as a clash to settle.
            return track.reason.code === 'episode_conflict' && isEpisode(track.matched_episode)
                ? track.matched_episode
                : null;
        default:
            return null;
    }
}

/** The suggestion, or failing that the matcher's unconfirmed guess. */
export const bestGuess = (track: ReviewTrack): Code | null =>
    suggestedCode(track) ?? (isEpisode(track.matched_episode) ? track.matched_episode : null);

/** A TV track the reviewer can decide: awaiting review, or already matched (as an episode or an extra). */
export const isDecidable = (track: ReviewTrack) =>
    track.state === 'review' ||
    (track.state === 'matched' && (track.group === 'episodes' || track.group === 'extras'));

export const codeFor = (track: ReviewTrack, choices: Choices): Code | null =>
    choices.get(track.title_id) ?? suggestedCode(track);

/**
 * Whether the episode chosen for a track is already in the library, so the
 * track carries an answer (skip by default, or replace or keep both).
 * Known from the destination preview before the first save; a track the
 * server already bounced says so itself for the episode it bounced on.
 */
export function alreadyThere(track: ReviewTrack, code: Code | null, inLibrary: InLibrary = new Map()): boolean {
    if (!isEpisode(code)) return false;
    if (track.suggested_action === 'resolve' && code === suggestedCode(track)) return true;
    return inLibrary.get(track.title_id) === true;
}

/** The answer for a track whose episode is already in the library: the reviewer's, else skip. */
export const resolutionFor = (
    track: ReviewTrack,
    choices: Choices,
    resolutions: Resolutions,
    inLibrary: InLibrary = new Map(),
): Resolution | undefined =>
    alreadyThere(track, codeFor(track, choices), inLibrary)
        ? (resolutions.get(track.title_id) ?? DEFAULT_RESOLUTION)
        : undefined;

/** What will happen to a track: its choice, or `skip` when its episode is in the library and it was skipped. */
export const decidedCode = (
    track: ReviewTrack,
    choices: Choices,
    resolutions: Resolutions,
    inLibrary: InLibrary = new Map(),
): Code | null => (resolutionFor(track, choices, resolutions, inLibrary) === 'skip' ? 'skip' : codeFor(track, choices));

export interface Decision {
    title_id: number;
    episode_code: Code;
    conflict_resolution?: Resolution;
}

export interface TvAction {
    label: string;
    enabled: boolean;
    /**
     * The batch to send: every track awaiting review, plus matched ones the
     * reviewer changed. A matched track left alone isn't resent (that would
     * record Engram's match as the reviewer's), unless nothing else would be
     * sent: approving a disc that was only held for a look confirms them all.
     */
    decisions: Decision[];
    /** Title ids that claim the same episode. */
    conflicts: ReadonlySet<number>;
}

/**
 * The TV primary action, worked out from the plan and the reviewer's choices.
 * It commits exactly what each track shows: add, extra, discard, and for an
 * episode already in the library, skip (the default), replace or keep both.
 */
export function tvAction(
    plan: ReviewPlan,
    choices: Choices,
    resolutions: Resolutions = new Map(),
    inLibrary: InLibrary = new Map(),
): TvAction {
    const claims = new Map<string, number[]>();
    let unresolved = 0;
    let episodes = 0;
    let extras = 0;
    let skipped = 0;
    let replaced = 0;
    let discarded = 0;
    const decisions: Decision[] = [];
    const untouched: Decision[] = [];
    for (const track of plan.tracks.filter(isDecidable)) {
        const code = codeFor(track, choices);
        if (code == null) {
            // A failed rip can be left for a re-rip; anything else awaiting review needs a choice.
            if (track.state === 'review' && track.suggested_action !== 'rerip') unresolved += 1;
            continue;
        }
        const decision: Decision = { title_id: track.title_id, episode_code: code };
        const there = alreadyThere(track, code, inLibrary);
        const resolution = there ? (resolutions.get(track.title_id) ?? DEFAULT_RESOLUTION) : undefined;
        if (resolution === 'skip') {
            // The library keeps its copy: this rip is discarded and claims no episode.
            skipped += 1;
            decisions.push({ ...decision, conflict_resolution: 'skip' });
            continue;
        }
        if (isEpisode(code)) {
            episodes += Math.max(1, episodeParts(code).length);
            // "S01E01E02" claims both episodes, "S01E01-E03" all three.
            for (const key of episodeParts(code)) {
                claims.set(key, [...(claims.get(key) ?? []), track.title_id]);
            }
            if (resolution) decision.conflict_resolution = resolution;
            if (resolution === 'overwrite') replaced += 1;
        } else if (code === 'extra') {
            extras += 1;
        } else if (code === 'skip') {
            discarded += 1;
        }
        const changed = choices.has(track.title_id) && code !== suggestedCode(track);
        if (track.state === 'review' || changed || decision.conflict_resolution) decisions.push(decision);
        else untouched.push(decision);
    }
    if (decisions.length === 0) decisions.push(...untouched);
    const conflicts = new Set([...claims.values()].filter((ids) => ids.length > 1).flat());
    const blocked = plan.blockers.some((b) => b.code === 'in_progress' || b.code === 'identity_unresolved');
    const off = (label: string): TvAction => ({ label, enabled: false, decisions, conflicts });

    if (unresolved) return off(`Choose ${unresolved} more`);
    if (conflicts.size) return off('Two tracks have the same episode');
    // The label says everything the press does, so a mixed set of choices reads as one.
    const adding = [episodes ? plural(episodes, 'episode') : '', extras ? plural(extras, 'extra') : ''].filter(Boolean);
    const parts = [
        adding.length ? `add ${adding.join(' and ')} to the library` : '',
        replaced ? `replace ${replaced} already there` : '',
        skipped ? `skip ${skipped} already there` : '',
        discarded ? `discard ${plural(discarded, 'track')}` : '',
    ].filter(Boolean);
    const sentence = parts.join(', ');
    const label = sentence ? sentence[0].toUpperCase() + sentence.slice(1) : 'Nothing to add';
    return { label, enabled: !blocked && decisions.length > 0, decisions, conflicts };
}

/** Movie tracks that could be filed as the movie. */
export const isFeatureCandidate = (track: ReviewTrack) =>
    (track.group === 'features' || track.group === 'alternates') &&
    (track.state === 'review' || track.state === 'matched');

/** The movie track to file: the reviewer's pick (if it is still a candidate), else the server's. */
export function movieFeature(plan: ReviewPlan, picked: number | null): ReviewTrack | null {
    const pick = plan.tracks.find((t) => t.title_id === picked && isFeatureCandidate(t));
    return pick ?? plan.tracks.find((t) => t.title_id === plan.primary_action.title_id) ?? null;
}

/** The server's label ("File #0 as the movie, keep 2 extras, delete 1 other rip"), for whichever cut is picked. */
export function movieLabel(plan: ReviewPlan, feature: ReviewTrack): string {
    const { label, title_id } = plan.primary_action;
    if (feature.title_id === title_id) return label;
    const rest = label.includes(',') ? label.slice(label.indexOf(',')) : '';
    return `Add #${feature.title_index} to the library as the movie${rest}`;
}

/** The TV choices as they stand, in the shape the destination preview takes, to ask what is already in the library. */
export const tvDeciding = (plan: ReviewPlan, choices: Choices = new Map()): { title_id: number; episode_code: Code }[] =>
    plan.tracks.filter(isDecidable).flatMap((track) => {
        const code = codeFor(track, choices);
        return code ? [{ title_id: track.title_id, episode_code: code }] : [];
    });

/** What approving a disc sends, when Engram is sure enough that nobody needs to look. */
export type Approval =
    | { kind: 'movie'; body: { title_id: number } }
    | { kind: 'tv'; body: { decisions: Decision[] } };

/**
 * A disc is "sure" when nothing is flagged and nothing is left to choose: a
 * movie with one feature-length track, or a TV disc whose every track was
 * matched with confidence. Anything else waits for a person.
 */
export function sureApproval(plan: ReviewPlan, inLibrary: InLibrary = new Map()): Approval | null {
    const action = plan.primary_action;
    if (plan.job_state !== 'review_needed' || plan.blockers.length > 0 || !action.enabled) return null;
    if (action.code === 'file_movie' && action.title_id != null) {
        return plan.tracks.filter(isFeatureCandidate).length === 1
            ? { kind: 'movie', body: { title_id: action.title_id } }
            : null;
    }
    if (action.code === 'file_episodes') {
        // Episodes known to be in the library already are skipped, as on the review card.
        const tv = tvAction(plan, new Map(), new Map(), inLibrary);
        const doubtful = plan.tracks.some((t) => isDecidable(t) && t.reason.code !== 'matched' && t.reason.code !== 'extra' && suggestedCode(t) !== 'extra' && suggestedCode(t) !== 'skip');
        return tv.enabled && !doubtful ? { kind: 'tv', body: { decisions: tv.decisions } } : null;
    }
    return null;
}
