import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useKBar } from 'kbar';
import { historySearchQuery } from '../api/history';
import { jobsQuery } from '../api/queries';
import { jobName } from '../format';
import { historyTitle, kindLabel, OUTCOME_LABELS, when } from '../history/describe';
import { FINISHED } from '../ui/jobStates';
import { useDebounced } from '../ui/useDebounced';
import type { Command } from './types';
import { useCommands } from './useCommands';

/** Typing this many letters into the palette starts looking through History. */
const MIN_LETTERS = 2;
const SEARCH_DELAY_MS = 250;

/**
 * Puts discs in the command palette: the ones in the drives and the queue are
 * always there, and typing a name also finds anything ever ripped. Choosing a
 * disc opens it where it lives (its review, its card, or its History page).
 * Renders nothing.
 */
export function DiscSearch() {
    const navigate = useNavigate();
    const { typed } = useKBar((state) => ({ typed: state.searchQuery }));
    const text = useDebounced(typed.trim(), SEARCH_DELAY_MS);
    // Read what the page already holds; the palette never fetches the disc list itself.
    const { data: jobs } = useQuery({ ...jobsQuery(), enabled: false });
    const { data: found } = useQuery({ ...historySearchQuery(text), enabled: text.length >= MIN_LETTERS });

    const current: Command[] = (Array.isArray(jobs) ? jobs : [])
        .filter((job) => !FINISHED.has(job.state))
        .map((job) => ({
            id: `search.disc.${job.id}`,
            name: job.state === 'review_needed' ? `Review ${jobName(job)}` : `Show ${jobName(job)}`,
            section: 'Discs',
            keywords: `${job.volume_label ?? ''} open find`,
            perform: () =>
                void (job.state === 'review_needed'
                    ? navigate({ to: '/review/$jobId', params: { jobId: job.id } })
                    : navigate({ to: '/', hash: `job-${job.id}` })),
        }));

    const past: Command[] = (text.length >= MIN_LETTERS && Array.isArray(found) ? found : []).map((job) => ({
        id: `search.history.${job.id}`,
        name: [
            `${historyTitle(job)}${job.tmdb_year ? ` (${job.tmdb_year})` : ''}`,
            kindLabel(job.content_type, job.detected_season),
            `${OUTCOME_LABELS[job.outcome ?? 'in_progress']} ${when(job.completed_at ?? job.created_at)}`.trim(),
        ].join(' · '),
        section: 'History',
        // The server matched this disc (by label or episode too), so the palette's own filter must keep it.
        keywords: `${text} ${job.volume_label ?? ''}`,
        perform: () => void navigate({ to: '/history/$jobId', params: { jobId: job.id } }),
    }));

    useCommands([...current, ...past]);
    return null;
}
