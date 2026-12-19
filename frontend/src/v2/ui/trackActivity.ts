/**
 * What the server is doing with a track right now, as it reports it: the
 * `activity` on a title from the titles endpoint, kept live by `title_activity`
 * messages. Nothing here is inferred from the track's state.
 */

/** The steps, in the order a track can go through them. */
export const ACTIVITY_PHASES = [
    'queued',
    'fingerprinting',
    'loading_references',
    'loading_model',
    'sampling',
    'preparing',
    'extracting_audio',
    'transcribing',
    'asking_ai',
] as const;

export type ActivityPhase = (typeof ACTIVITY_PHASES)[number];

/** A track's step in progress. */
export interface Activity {
    phase: ActivityPhase;
    /** Whole percent of the step done, for the steps that have one (samples, transcription). */
    percent: number | null;
    /** Seconds the step had run when the server sent this. */
    phase_elapsed_seconds: number;
    /** What started it: the AI check on one track, or matching after a rip. */
    source: 'ai_check' | 'matching';
}

const LABELS: Record<ActivityPhase, string> = {
    queued: 'Queued',
    fingerprinting: 'Checking fingerprint',
    loading_references: 'Reading subtitles',
    loading_model: 'Loading speech model',
    sampling: 'Transcribing samples',
    preparing: 'Preparing audio',
    extracting_audio: 'Extracting audio',
    transcribing: 'Transcribing',
    asking_ai: 'Asking AI',
};

const isPhase = (phase: unknown): phase is ActivityPhase => (ACTIVITY_PHASES as readonly unknown[]).includes(phase);

/** The activity on a track, when it has a known shape. A step this page does not know is no activity. */
export function activityOf(title: { activity?: unknown } | null | undefined): Activity | null {
    const raw = title?.activity as Partial<Record<keyof Activity, unknown>> | null | undefined;
    if (!raw || !isPhase(raw.phase)) return null;
    return {
        phase: raw.phase,
        percent: typeof raw.percent === 'number' ? raw.percent : null,
        phase_elapsed_seconds: typeof raw.phase_elapsed_seconds === 'number' ? raw.phase_elapsed_seconds : 0,
        source: raw.source === 'matching' ? 'matching' : 'ai_check',
    };
}

/** Whether the track is being worked on right now, as opposed to waiting its turn. */
export const isWorking = (activity: Pick<Activity, 'phase'> | null | undefined): boolean => !!activity && activity.phase !== 'queued';

/** "Transcribing 37%", "Asking AI". */
export function phaseLabel(activity: Pick<Activity, 'phase' | 'percent'>): string {
    const label = LABELS[activity.phase];
    return activity.percent == null ? label : `${label} ${activity.percent}%`;
}
