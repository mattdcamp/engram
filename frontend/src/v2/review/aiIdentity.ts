import type { Job } from '../api/queries';
import { IDENTITY_STATES } from '../dashboard/useDiscActions';
import { parseAiIdentity, type AiIdentity } from './identity';

/** An AI identity suggestion that can be used as it stands. */
export type ReadySuggestion = AiIdentity & { name: string; tmdb_id: number; content_type: 'movie' | 'tv' };

/**
 * What the AI thinks the disc is, when that is worth offering: the check is
 * done, it named a TMDB title, the server takes an identity answer in this
 * state, and it differs from what the disc is identified as now (another
 * title, kind, or season). Null otherwise.
 */
export function aiSuggestionFor(
    job: Pick<Job, 'state' | 'ai_identity_json' | 'tmdb_id' | 'content_type' | 'detected_season'>,
): ReadySuggestion | null {
    if (!IDENTITY_STATES.has(job.state)) return null;
    const ai = parseAiIdentity(job.ai_identity_json);
    if (ai?.status !== 'ready' || !ai.name || ai.tmdb_id == null || !ai.content_type) return null;
    const same =
        ai.tmdb_id === job.tmdb_id &&
        ai.content_type === job.content_type &&
        (ai.content_type !== 'tv' || ai.season == null || ai.season === job.detected_season);
    return same ? null : (ai as ReadySuggestion);
}

/** What "Use suggestion" does, in words, for where it is shown. */
export function suggestionEffect(state: string, where: 'card' | 'review'): string {
    if (state === 'ripping') {
        return 'Using it identifies the disc again as this. The rip carries on; tracks already ripped are matched again.';
    }
    return where === 'review'
        ? 'Using it identifies the disc again as this, and Engram looks at its tracks again. Choices made on this page are dropped.'
        : 'Using it identifies the disc again as this, and Engram looks at its tracks again.';
}
