import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import * as client from '../../api/client';
import { jobKey, jobsKey, titlesKey, type Job, type Title } from '../api/queries';
import { applyLiveMessage } from './applyLiveMessage';

const job = (id: number, extra: Partial<Job> = {}) => ({ id, state: 'ripping', progress_percent: 10, ...extra }) as Job;
const title = (id: number, extra: Partial<Title> = {}) => ({ id, job_id: 1, state: 'pending', ...extra }) as Title;

function cache() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    queryClient.setQueryData(jobsKey(), [job(1), job(2)]);
    queryClient.setQueryData(jobKey(1), job(1));
    queryClient.setQueryData(titlesKey(1), [title(10), title(11)]);
    return queryClient;
}

const invalidated = (queryClient: QueryClient, key: readonly unknown[]) =>
    queryClient.getQueryState(key)?.isInvalidated ?? false;

describe('applyLiveMessage', () => {
    it('patches a job in the list and in its own query without refetching', () => {
        const queryClient = cache();
        applyLiveMessage(queryClient, { type: 'job_update', job_id: 1, state: 'matching', progress_percent: 55 } as never);

        expect(queryClient.getQueryData<Job[]>(jobsKey())![0]).toMatchObject({ state: 'matching', progress_percent: 55 });
        expect(queryClient.getQueryData<Job[]>(jobsKey())![1]).toEqual(job(2));
        expect(queryClient.getQueryData<Job>(jobKey(1))).toMatchObject({ state: 'matching' });
        expect(invalidated(queryClient, jobsKey())).toBe(false);
    });

    it('reloads the list for a job it has not seen (a disc just inserted)', () => {
        const queryClient = cache();
        applyLiveMessage(queryClient, { type: 'job_update', job_id: 3, state: 'identifying' } as never);
        expect(invalidated(queryClient, jobsKey())).toBe(true);
    });

    it('refetches what is derived from a job, never what it patched', () => {
        const queryClient = cache();
        const planKey = [{ _id: 'getReviewPlan', path: { job_id: 1 } }];
        const otherPlanKey = [{ _id: 'getReviewPlan', path: { job_id: 2 } }];
        queryClient.setQueryData(planKey, { groups: [] });
        queryClient.setQueryData(otherPlanKey, { groups: [] });

        applyLiveMessage(queryClient, { type: 'title_update', job_id: 1, title_id: 10, state: 'matched' } as never);

        expect(invalidated(queryClient, planKey)).toBe(true);
        expect(invalidated(queryClient, otherPlanKey)).toBe(false);
        expect(invalidated(queryClient, titlesKey(1))).toBe(false);
        expect(invalidated(queryClient, jobKey(1))).toBe(false);
    });

    it('patches a title and leaves its neighbours alone', () => {
        const queryClient = cache();
        applyLiveMessage(queryClient, {
            type: 'title_update', job_id: 1, title_id: 11, state: 'matched', matched_episode: 'S01E02',
        } as never);
        const titles = queryClient.getQueryData<Title[]>(titlesKey(1))!;
        expect(titles[1]).toMatchObject({ state: 'matched', matched_episode: 'S01E02' });
        expect(titles[0]).toEqual(title(10));
    });

    it('reloads a cached title list that is missing the updated title', () => {
        const queryClient = cache();
        applyLiveMessage(queryClient, { type: 'title_update', job_id: 1, title_id: 99, state: 'ripping' } as never);
        expect(invalidated(queryClient, titlesKey(1))).toBe(true);
    });

    it('shows a live transcription step on the title', () => {
        const queryClient = cache();
        const activity = { phase: 'transcribing', percent: 40, phase_elapsed_seconds: 3, source: 'matching' };
        applyLiveMessage(queryClient, { type: 'title_activity', job_id: 1, title_id: 10, activity } as never);
        expect(queryClient.getQueryData<Title[]>(titlesKey(1))![0].activity).toEqual(activity);
    });

    it('reloads titles and jobs when a disc scan finds titles', () => {
        const queryClient = cache();
        applyLiveMessage(queryClient, { type: 'titles_discovered', job_id: 1, titles: [] } as never);
        expect(invalidated(queryClient, titlesKey(1))).toBe(true);
        expect(invalidated(queryClient, jobsKey())).toBe(true);
    });

    it('hands an AI match outcome to the waiting request and refreshes the titles', () => {
        const queryClient = cache();
        const deliver = vi.spyOn(client, 'deliverLLMMatchResult');
        const message = { type: 'llm_match_result', job_id: 1, title_id: 10, status_code: 200, result: {} } as const;
        applyLiveMessage(queryClient, message);
        expect(deliver).toHaveBeenCalledWith(message);
        expect(invalidated(queryClient, titlesKey(1))).toBe(true);
    });
});
