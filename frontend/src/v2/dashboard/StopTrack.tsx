import { useMutation } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { stopTrackMutation, type LiveTitle } from '../api/dashboard';
import { errorText, type Job } from '../api/queries';
import type { Outcome } from './useDiscActions';

/** How long an armed Stop waits for its second tap before it disarms. */
export const STOP_CONFIRM_MS = 4000;

/**
 * Stop the track being ripped. Two taps: MakeMKV can't pause a track, so
 * stopping throws away what was ripped of it (it can be tens of GB). The
 * first tap arms it; a second within a few seconds stops it.
 */
export function StopTrack({
    job,
    title,
    label,
    report,
    refresh,
}: {
    job: Job;
    title: LiveTitle;
    /** "track 3", for the outcome and the button's name. */
    label: string;
    report: (outcome: Outcome) => void;
    refresh: () => void;
}) {
    const [armed, setArmed] = useState(false);
    const stop = useMutation({
        ...stopTrackMutation(),
        onSuccess: (data) => {
            const state = (data as { title_state?: string }).title_state;
            report({
                tone: 'good',
                text:
                    state === 'review'
                        ? `Stopped the re-rip of ${label}. It waits in review.`
                        : `Stopped ${label}. What was ripped of it is discarded; the rip moves on.`,
            });
            refresh();
        },
        onError: (error) => {
            report({ tone: 'bad', text: `Could not stop ${label}: ${errorText(error)}` });
            refresh();
        },
    });

    useEffect(() => {
        if (!armed) return;
        const timer = window.setTimeout(() => setArmed(false), STOP_CONFIRM_MS);
        return () => window.clearTimeout(timer);
    }, [armed]);

    return (
        <button
            type="button"
            data-testid={`stop-track-${title.id}`}
            data-armed={armed}
            disabled={stop.isPending}
            aria-label={armed ? `Confirm: stop ripping ${label} and discard it` : `Stop ripping ${label}`}
            title="Stops ripping this track and skips it. What was ripped of it is discarded; the rip moves on to the next track."
            onClick={() => {
                if (!armed) {
                    setArmed(true);
                    return;
                }
                setArmed(false);
                stop.mutate({ path: { job_id: job.id, title_id: title.id } });
            }}
            className={`rounded-md border px-3 py-1.5 text-sm font-medium focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 ${
                armed ? 'border-bad bg-bad text-on-accent hover:opacity-90' : 'border-line bg-surface text-bad hover:border-bad/50 hover:bg-bad/10'
            }`}
        >
            {stop.isPending ? 'Stopping…' : armed ? 'Stop and discard?' : 'Stop this track'}
        </button>
    );
}
