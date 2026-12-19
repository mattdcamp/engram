import type { Title } from '../api/queries';
import { phaseLabel, type Activity } from '../ui/trackActivity';
import { formatEpisodeCode } from './episodeCodes';

export { activityOf, isWorking, type Activity } from '../ui/trackActivity';

/** Seconds as m:ss. */
const clockText = (total: number) => {
    const seconds = Math.max(0, Math.floor(total));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** "Transcribing 37% · 1:42", "Asking AI · 0:08". */
export function activityText(activity: Activity, elapsed: number): string {
    return `${phaseLabel(activity)} · ${clockText(elapsed)}`;
}

/** One quote the AI gave, and whether Engram found it in the track's dialogue. */
export interface AiQuote {
    quote: string;
    episode: number;
    verified: boolean;
}

/** The AI's saved episode suggestion for a track (`match_details.llm_suggestion`). */
export interface AiSuggestion {
    episode: number;
    /** For a track the AI said holds several episodes in a row: the last of them. Null for one episode. */
    through: number | null;
    confidence: number | null;
    reasoning: string;
    evidence: AiQuote[] | null;
    model: string | null;
}

export function aiSuggestionOf(title: Pick<Title, 'match_details'> | undefined): AiSuggestion | null {
    if (!title?.match_details) return null;
    let details: unknown;
    try {
        details = JSON.parse(title.match_details);
    } catch {
        return null;
    }
    const raw = (details as { llm_suggestion?: Record<string, unknown> } | null)?.llm_suggestion;
    if (!raw || typeof raw.episode !== 'number' || !Number.isInteger(raw.episode)) return null;
    const evidence = Array.isArray(raw.evidence)
        ? raw.evidence
              .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
              .filter((e) => typeof e.quote === 'string' && typeof e.episode === 'number')
              .map((e) => ({ quote: e.quote as string, episode: e.episode as number, verified: e.verified === true }))
        : null;
    const through = raw.through_episode;
    return {
        episode: raw.episode,
        through:
            typeof through === 'number' && Number.isInteger(through) && through > raw.episode && through - raw.episode < MAX_RUN
                ? through
                : null,
        confidence: typeof raw.confidence === 'number' ? raw.confidence : null,
        reasoning: typeof raw.reasoning === 'string' ? raw.reasoning : '',
        evidence,
        model: typeof raw.model === 'string' && raw.model ? raw.model : null,
    };
}

export const pad = (n: number) => String(n).padStart(2, '0');

/** The longest run of episodes read from a suggestion; the server allows no more. */
const MAX_RUN = 6;

/** The episodes the AI's pick covers: one, or a run for a track it said holds several. */
export const aiEpisodes = (suggestion: Pick<AiSuggestion, 'episode' | 'through'>): number[] =>
    Array.from({ length: (suggestion.through ?? suggestion.episode) - suggestion.episode + 1 }, (_, i) => suggestion.episode + i);

/** The episode code for the AI's pick in a season ("S01E03", "S04E01-E02"), or null without a season. */
export const aiCode = (season: number | null, suggestion: Pick<AiSuggestion, 'episode' | 'through'>) =>
    season == null ? null : formatEpisodeCode(season, aiEpisodes(suggestion));
