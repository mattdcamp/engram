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
import { jobIdOfKey, jobKey, jobsKey, titlesKey, type Job, type Title } from '../api/queries';

const PATCHED = new Set([jobKey(0)[0]._id, titlesKey(0)[0]._id, jobsKey()[0]._id]);

/** Refetch what is derived from a job (anything keyed on it that isn't patched). */
function invalidateDerived(queryClient: QueryClient, jobId: number): void {
    void queryClient.invalidateQueries({
        predicate: (query) =>
            jobIdOfKey(query.queryKey) === jobId &&
            !PATCHED.has((query.queryKey[0] as { _id?: string })._id ?? ''),
    });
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
            const merge = (job: Job): Job => ({ ...job, ...(fields as Partial<Job>) });
            let known = false;
            queryClient.setQueryData<Job[]>(jobsKey(), (jobs) =>
                jobs?.map((job) => {
                    if (job.id !== jobId) return job;
                    known = true;
                    return merge(job);
                }),
            );
            queryClient.setQueryData<Job>(jobKey(jobId), (job) => (job ? merge(job) : job));
            // A job the list hasn't seen yet (a disc just inserted).
            if (!known && queryClient.getQueryData(jobsKey())) {
                void queryClient.invalidateQueries({ queryKey: jobsKey() });
            }
            invalidateDerived(queryClient, jobId);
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
