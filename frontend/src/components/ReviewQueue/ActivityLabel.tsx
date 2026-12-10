import { useEffect, useState } from 'react';
import type { TitleActivity } from '../../types';
import { activityText } from './activityText';

function TickingLabel({ activity }: { activity: TitleActivity }) {
    // The server says how long the phase had run when it sent this; count on
    // from there with the browser's clock, so the two clocks need not agree.
    // The parent keys this by phase, so a percentage update keeps the clock
    // running and a new phase starts it again.
    const [elapsed, setElapsed] = useState(activity.phase_elapsed_seconds);
    useEffect(() => {
        const startedAt = Date.now() - activity.phase_elapsed_seconds * 1000;
        const id = setInterval(() => setElapsed((Date.now() - startedAt) / 1000), 1000);
        return () => clearInterval(id);
        // Only the first report of a phase sets its start.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <>{activityText(activity, elapsed)}</>;
}

/**
 * A track's whole-file transcription or AI request in progress, e.g.
 * "Transcribing 37% · 1:42" or "Asking AI · 0:08", with a clock that ticks.
 */
export function ActivityLabel({ activity }: { activity: TitleActivity }) {
    return (
        <span data-testid="title-activity" data-phase={activity.phase}>
            <TickingLabel key={activity.phase} activity={activity} />
        </span>
    );
}
