import type { ReviewPlan, ReviewTrack } from '../api/queries';

/** A review decision for one track: an episode code, `extra` or `skip`. */
export type Code = string;

/** The reviewer's choices so far, by title id. Unsaved until the action runs. */
export type Choices = ReadonlyMap<number, Code>;

export const isEpisode = (code: Code | null | undefined): code is Code => !!code && /^S\d+E\d+/i.test(code);

/** What the server suggests for a track, or null when it needs you to choose. */
export function suggestedCode(track: ReviewTrack): Code | null {
    switch (track.suggested_action) {
        case 'keep':
            return isEpisode(track.matched_episode) ? track.matched_episode : null;
        case 'extra':
            return 'extra';
        case 'discard':
            return 'skip';
        default:
            return null;
    }
}

/** A TV track the reviewer can decide: awaiting review, or already matched to an episode. */
export const isDecidable = (track: ReviewTrack) =>
    track.state === 'review' || (track.state === 'matched' && track.group === 'episodes');

export const codeFor = (track: ReviewTrack, choices: Choices): Code | null =>
    choices.get(track.title_id) ?? suggestedCode(track);

export interface TvAction {
    label: string;
    enabled: boolean;
    /** The batch to send: every track awaiting review, plus matched ones the reviewer changed. */
    decisions: { title_id: number; episode_code: Code }[];
    /** Title ids that claim the same episode. */
    conflicts: ReadonlySet<number>;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The TV primary action, worked out from the plan and the reviewer's choices. */
export function tvAction(plan: ReviewPlan, choices: Choices): TvAction {
    const decidable = plan.tracks.filter(isDecidable);
    const claims = new Map<string, number[]>();
    let unresolved = 0;
    let episodes = 0;
    let extras = 0;
    const decisions: TvAction['decisions'] = [];
    for (const track of decidable) {
        const code = codeFor(track, choices);
        if (code == null) {
            if (track.state === 'review') unresolved += 1;
            continue;
        }
        if (isEpisode(code)) {
            episodes += 1;
            const key = code.toUpperCase();
            claims.set(key, [...(claims.get(key) ?? []), track.title_id]);
        } else if (code === 'extra') {
            extras += 1;
        }
        const changed = choices.has(track.title_id) && code !== suggestedCode(track);
        if (track.state === 'review' || changed) decisions.push({ title_id: track.title_id, episode_code: code });
    }
    const conflicts = new Set([...claims.values()].filter((ids) => ids.length > 1).flat());
    const blocked = plan.blockers.some((b) => b.code === 'in_progress' || b.code === 'identity_unresolved');

    if (unresolved) return { label: `Choose ${unresolved} more`, enabled: false, decisions, conflicts };
    if (conflicts.size) return { label: 'Two tracks have the same episode', enabled: false, decisions, conflicts };
    let label = `File ${plural(episodes, 'episode')}`;
    if (extras) label += ` and ${plural(extras, 'extra')}`;
    return {
        label,
        enabled: !blocked && decisions.length > 0 && episodes + extras > 0,
        decisions,
        conflicts,
    };
}

/** Movie tracks that could be filed as the movie. */
export const isFeatureCandidate = (track: ReviewTrack) =>
    (track.group === 'features' || track.group === 'alternates') &&
    (track.state === 'review' || track.state === 'matched');

/** The movie track to file: the reviewer's pick, else the server's. */
export function movieFeature(plan: ReviewPlan, picked: number | null): ReviewTrack | null {
    const id = picked ?? plan.primary_action.title_id;
    return plan.tracks.find((t) => t.title_id === id) ?? null;
}

export function movieLabel(plan: ReviewPlan, feature: ReviewTrack): string {
    const others = plan.tracks.length - 1;
    return `File #${feature.title_index} as the movie${others ? `, skip ${others} other${others === 1 ? '' : 's'}` : ''}`;
}
