import type { Title } from '../api/queries';

/** A track's slow step in progress, as the server reports it (`title_activity`). */
export interface Activity {
    phase: 'preparing' | 'transcribing' | 'asking_ai';
    percent: number | null;
    phase_elapsed_seconds: number;
    source: 'ai_check' | 'matching';
}

/** The activity on a track, when it has a known shape. */
export function activityOf(title: Pick<Title, 'activity'> | undefined): Activity | null {
    const raw = title?.activity as Partial<Activity> | null | undefined;
    if (!raw || (raw.phase !== 'preparing' && raw.phase !== 'transcribing' && raw.phase !== 'asking_ai')) return null;
    return {
        phase: raw.phase,
        percent: typeof raw.percent === 'number' ? raw.percent : null,
        phase_elapsed_seconds: typeof raw.phase_elapsed_seconds === 'number' ? raw.phase_elapsed_seconds : 0,
        source: raw.source === 'matching' ? 'matching' : 'ai_check',
    };
}

/** Seconds as m:ss. */
const clockText = (total: number) => {
    const seconds = Math.max(0, Math.floor(total));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** "Transcribing 37% · 1:42", "Asking AI · 0:08". */
export function activityText(activity: Activity, elapsed: number): string {
    const clock = clockText(elapsed);
    switch (activity.phase) {
        case 'preparing':
            return `Preparing audio · ${clock}`;
        case 'transcribing':
            return activity.percent == null ? `Transcribing · ${clock}` : `Transcribing ${activity.percent}% · ${clock}`;
        case 'asking_ai':
            return `Asking AI · ${clock}`;
    }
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
    return {
        episode: raw.episode,
        confidence: typeof raw.confidence === 'number' ? raw.confidence : null,
        reasoning: typeof raw.reasoning === 'string' ? raw.reasoning : '',
        evidence,
        model: typeof raw.model === 'string' && raw.model ? raw.model : null,
    };
}

export const pad = (n: number) => String(n).padStart(2, '0');

/** The episode code for the AI's pick in a season ("S01E03"), or null without a season. */
export const aiCode = (season: number | null, episode: number) => (season == null ? null : `S${pad(season)}E${pad(episode)}`);
