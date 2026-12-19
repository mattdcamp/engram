import type { TitleActivity } from '../../types';

/** Seconds as m:ss ("0:08", "1:42", "61:05"). */
export function formatClock(totalSeconds: number): string {
    const seconds = Math.max(0, Math.floor(totalSeconds));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** The words for a track's running step, with how long the step has run. */
export function activityText(activity: TitleActivity, elapsedSeconds: number): string {
    const clock = formatClock(elapsedSeconds);
    switch (activity.phase) {
        case 'preparing':
            return `Preparing audio · ${clock}`;
        case 'transcribing':
            return activity.percent == null
                ? `Transcribing · ${clock}`
                : `Transcribing ${activity.percent}% · ${clock}`;
        case 'asking_ai':
            return `Asking AI · ${clock}`;
        case 'queued':
            return `Queued · ${clock}`;
        default:
            // The steps of matching the new interface names (reading subtitles,
            // transcribing samples and so on); here they are one "Matching".
            return `Matching · ${clock}`;
    }
}
