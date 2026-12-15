/**
 * Asking the AI which episode one track is, and accepting its answer.
 *
 * The ask runs in the background on the server (minutes of transcription);
 * its progress arrives as `title_activity` and its outcome as
 * `llm_match_result`, which `live/applyLiveMessage` hands to the waiting
 * call. The shared client already does that wait (with a status poll for a
 * missed message), so it is reused here rather than written twice.
 */
import { ApiError, runLLMMatch } from '../../api/client';
import { reassignEpisodeApiJobsJobIdTitlesTitleIdReassignPost } from './generated/sdk.gen';

/** Why an ask ended without a suggestion, in words. */
const REASONS: Record<string, string> = {
    ai_disabled: 'AI episode matching is off in Settings.',
    not_configured: 'No AI provider is set up. Add one in Settings.',
    no_show: 'This disc has no show, so there is nothing to match against.',
    no_season: 'Choose the season first, then try again.',
    show_not_found: 'The show could not be found on TMDB.',
    no_match: 'The AI found no confident match.',
    context_changed: 'The disc changed while the AI was working. Try again.',
    job_ended: 'The disc was discarded or finished while the AI was working.',
};
const FAILURES: Record<string, string> = {
    matcher_unavailable: 'The episode matcher isn’t ready for this show yet. Try again shortly.',
    transcription_failed: 'This track couldn’t be transcribed, so there was nothing to match.',
    llm_error: 'The AI provider call failed. Check the provider in Settings.',
};
const GENERIC = 'The AI match failed. Check the server log.';

/**
 * Ask the AI about one track and wait for its answer. Resolves with null when
 * it made a suggestion (it is saved on the track and shows there), or with
 * the reason it made none. `force` asks again even with a saved suggestion.
 */
export async function askAiAboutTrack(
    jobId: number,
    titleId: number,
    options: { force?: boolean; season?: number } = {},
): Promise<string | null> {
    try {
        const result = await runLLMMatch(jobId, titleId, options);
        if (result.suggestion || !result.reason || result.reason === 'cached') return null;
        if (result.reason === 'internal_error') return GENERIC;
        return REASONS[result.reason] ?? `The AI made no suggestion (${result.reason}).`;
    } catch (error) {
        if (error instanceof ApiError) {
            try {
                const body = JSON.parse(error.body) as { reason?: string; message?: string };
                if (body.message) return body.message;
                if (body.reason && FAILURES[body.reason]) return FAILURES[body.reason];
            } catch {
                // Not JSON: the generic sentence below.
            }
        }
        return GENERIC;
    }
}

/** Use the AI's episode for a track, recorded as the AI's pick. Nothing is added until the disc is approved. */
export async function acceptAiSuggestion(jobId: number, titleId: number, episodeCode: string): Promise<void> {
    await reassignEpisodeApiJobsJobIdTitlesTitleIdReassignPost({
        path: { job_id: jobId, title_id: titleId },
        body: { episode_code: episodeCode, source: 'ai_llm' },
        throwOnError: true,
    });
}
