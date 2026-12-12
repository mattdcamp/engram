/**
 * Fold one WebSocket message into the v2 query cache.
 *
 * Messages that carry the changed fields (`job_update`, `title_update`,
 * `title_activity`) patch the cached job or title in place, so every screen
 * showing it updates at once with no request. Anything the message can't
 * patch, such as a new job or derived data like a review plan, is
 * invalidated and refetched by whichever screen is showing it.
 */
import type { QueryClient } from '@tanstack/react-query';
import { deliverLLMMatchResult } from '../../api/client';
import type { WebSocketMessage } from '../../types';
import { jobKey, jobsKey, reviewPlanKey, titlesKey, type Job, type Title } from '../api/queries';

/** `job_update` fields that only report progress: nothing derived changes. */
const PROGRESS_ONLY = new Set(['progress_percent', 'current_speed', 'eta_seconds', 'current_title']);

/** Fields `job_update` never carries in full (TMDB name, year, id): reload the job when these move. */
const IDENTITY_FIELDS = ['detected_title', 'content_type', 'detected_season'];

const pendingPlans = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * Refetch the review plan derived from a job's titles. Only the plan: the
 * poster and the season roster don't change with a job's progress. A burst of
 * title updates (a batch being filed) collapses into one refetch.
 */
function invalidateDerived(queryClient: QueryClient, jobId: number): void {
    if (pendingPlans.has(jobId)) return;
    pendingPlans.set(
        jobId,
        setTimeout(() => {
            pendingPlans.delete(jobId);
            void queryClient.invalidateQueries({ queryKey: reviewPlanKey(jobId) });
        }, 250),
    );
}

function patchJob(queryClient: QueryClient, jobId: number, patch: (job: Job) => Job): boolean {
    let known = false;
    queryClient.setQueryData<Job[]>(jobsKey(), (jobs) =>
        jobs?.map((job) => {
            if (job.id !== jobId) return job;
            known = true;
            return patch(job);
        }),
    );
    queryClient.setQueryData<Job>(jobKey(jobId), (job) => (job ? patch(job) : job));
    return known;
}

function patchTitle(
    queryClient: QueryClient,
    jobId: number,
    titleId: number,
    patch: (title: Title) => Title,
): void {
    let found = false;
    queryClient.setQueryData<Title[]>(titlesKey(jobId), (titles) =>
        titles?.map((title) => {
            if (title.id !== titleId) return title;
            found = true;
            return patch(title);
        }),
    );
    // Cached but missing this title: the list is out of date, so reload it.
    if (!found && queryClient.getQueryData(titlesKey(jobId))) {
        void queryClient.invalidateQueries({ queryKey: titlesKey(jobId) });
    }
}

export function applyLiveMessage(queryClient: QueryClient, message: WebSocketMessage): void {
    switch (message.type) {
        case 'job_update': {
            const { type, job_id: jobId, ...fields } = message;
            // The server sends "" to clear a field; REST reports it as null.
            const changes = Object.fromEntries(
                Object.entries(fields).map(([key, value]) => [key, value === '' && key !== 'current_speed' ? null : value]),
            ) as Partial<Job>;
            const known = patchJob(queryClient, jobId, (job) => {
                const merged = { ...job, ...changes };
                if (changes.state && changes.state !== job.state) {
                    // A new phase is progress by definition, and the last phase's
                    // speed and time left no longer apply.
                    if (changes.looks_stuck === undefined) {
                        merged.looks_stuck = false;
                        merged.stalled_for_seconds = null;
                    }
                    if (changes.current_speed === undefined) merged.current_speed = '';
                    if (changes.eta_seconds === undefined) merged.eta_seconds = 0;
                }
                return merged;
            });
            const keys = Object.keys(changes);
            // A job the list hasn't seen yet (a disc just inserted), or one whose
            // identity changed (the message has no TMDB name, year or id).
            if ((!known && queryClient.getQueryData(jobsKey())) || keys.some((k) => IDENTITY_FIELDS.includes(k))) {
                void queryClient.invalidateQueries({ queryKey: jobsKey() });
                void queryClient.invalidateQueries({ queryKey: jobKey(jobId) });
            }
            if (keys.some((k) => !PROGRESS_ONLY.has(k))) invalidateDerived(queryClient, jobId);
            return;
        }
        case 'backup_progress': {
            const percent =
                message.total_bytes > 0
                    ? Math.min(100, Math.round((message.current_bytes / message.total_bytes) * 100))
                    : 0;
            patchJob(queryClient, message.job_id, (job) => ({
                ...job,
                progress_percent: percent,
                current_speed: message.speed ?? job.current_speed,
                eta_seconds: message.eta ?? job.eta_seconds,
            }));
            return;
        }
        case 'title_update': {
            // `error` has no column on the titles endpoint's shape; the next
            // titles fetch carries the failure reason in match_details.
            const { type, job_id: jobId, title_id: titleId, error, ...fields } = message;
            patchTitle(queryClient, jobId, titleId, (title) => ({
                ...title,
                ...(fields as Partial<Title>),
            }));
            invalidateDerived(queryClient, jobId);
            return;
        }
        case 'title_activity':
            patchTitle(queryClient, message.job_id, message.title_id, (title) => ({
                ...title,
                activity: message.activity as Title['activity'],
            }));
            return;
        case 'titles_discovered':
            void queryClient.invalidateQueries({ queryKey: titlesKey(message.job_id) });
            void queryClient.invalidateQueries({ queryKey: jobKey(message.job_id) });
            void queryClient.invalidateQueries({ queryKey: jobsKey() });
            return;
        case 'drive_event':
        case 'parked_discs':
            void queryClient.invalidateQueries({ queryKey: jobsKey() });
            return;
        case 'llm_match_result':
            deliverLLMMatchResult(message);
            void queryClient.invalidateQueries({ queryKey: titlesKey(message.job_id) });
            invalidateDerived(queryClient, message.job_id);
            return;
        default:
            return;
    }
}
