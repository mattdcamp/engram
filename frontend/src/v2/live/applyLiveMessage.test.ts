import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from '../../api/client';
import { armedDrivesKey, discSummariesKey, drivesKey, parkedDiscsKey, storageKey } from '../api/dashboard';
import { jobKey, jobsKey, posterQuery, reviewPlanKey, titlesKey, type Job, type Title } from '../api/queries';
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
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => {
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
    });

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

    it('refetches the review plan after a title changes, once per burst, and nothing else', () => {
        const queryClient = cache();
        const posterKey = posterQuery(1).queryKey;
        queryClient.setQueryData(reviewPlanKey(1), { groups: [] });
        queryClient.setQueryData(reviewPlanKey(2), { groups: [] });
        queryClient.setQueryData(posterKey, { poster_url: null });

        applyLiveMessage(queryClient, { type: 'title_update', job_id: 1, title_id: 10, state: 'matched' } as never);
        applyLiveMessage(queryClient, { type: 'title_update', job_id: 1, title_id: 11, state: 'matched' } as never);
        expect(invalidated(queryClient, reviewPlanKey(1))).toBe(false);
        vi.advanceTimersByTime(300);

        expect(invalidated(queryClient, reviewPlanKey(1))).toBe(true);
        expect(invalidated(queryClient, reviewPlanKey(2))).toBe(false);
        expect(invalidated(queryClient, posterKey)).toBe(false);
        expect(invalidated(queryClient, titlesKey(1))).toBe(false);
    });

    it('a progress tick refetches nothing', () => {
        const queryClient = cache();
        queryClient.setQueryData(reviewPlanKey(1), { groups: [] });
        applyLiveMessage(queryClient, {
            type: 'job_update', job_id: 1, progress_percent: 61, current_speed: '20 MB/s', eta_seconds: 90,
        } as never);
        vi.advanceTimersByTime(300);
        expect(invalidated(queryClient, reviewPlanKey(1))).toBe(false);
        expect(queryClient.getQueryData<Job>(jobKey(1))).toMatchObject({ progress_percent: 61, current_speed: '20 MB/s' });
    });

    it('a new phase drops the last phase\'s speed, time left and stall warning', () => {
        const queryClient = cache();
        queryClient.setQueryData(jobKey(1), job(1, { current_speed: '20 MB/s', eta_seconds: 90, looks_stuck: true }));
        applyLiveMessage(queryClient, { type: 'job_update', job_id: 1, state: 'matching' } as never);
        expect(queryClient.getQueryData<Job>(jobKey(1))).toMatchObject({
            state: 'matching', current_speed: '', eta_seconds: 0, looks_stuck: false,
        });
    });

    it('reloads the job when its identity changes, since the message has no TMDB name', () => {
        const queryClient = cache();
        applyLiveMessage(queryClient, { type: 'job_update', job_id: 1, detected_title: 'Blade Runner' } as never);
        expect(invalidated(queryClient, jobKey(1))).toBe(true);
        expect(invalidated(queryClient, jobsKey())).toBe(true);
    });

    it('treats "" from the server as a cleared field', () => {
        const queryClient = cache();
        queryClient.setQueryData(jobKey(1), job(1, { runtime_warning: 'Runs long' }));
        applyLiveMessage(queryClient, { type: 'job_update', job_id: 1, runtime_warning: '' } as never);
        expect(queryClient.getQueryData<Job>(jobKey(1))!.runtime_warning).toBeNull();
    });

    it('shows backup progress', () => {
        const queryClient = cache();
        applyLiveMessage(queryClient, {
            type: 'backup_progress', job_id: 1, current_bytes: 30, total_bytes: 120, speed: '18 MB/s', eta: 300,
        });
        expect(queryClient.getQueryData<Job[]>(jobsKey())![0]).toMatchObject({
            progress_percent: 25, current_speed: '18 MB/s', eta_seconds: 300,
        });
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

    it('shows subtitle download progress on the job', () => {
        const queryClient = cache();
        applyLiveMessage(queryClient, { type: 'subtitle_event', job_id: 1, status: 'downloading', downloaded: 3, total: 8, failed_count: 1 });
        expect(queryClient.getQueryData<Job>(jobKey(1))).toMatchObject({
            subtitle_status: 'downloading', subtitles_downloaded: 3, subtitles_total: 8, subtitles_failed: 1,
        });
        expect(queryClient.getQueryData<Job[]>(jobsKey())![0].subtitle_status).toBe('downloading');
    });

    it('arms and disarms one drive in place', () => {
        const queryClient = cache();
        const identity = { title: 'Firefly', content_type: 'tv', season: 1, tmdb_id: null, disc_number: null };
        queryClient.setQueryData(armedDrivesKey(), { armed: { 'F:': identity } });
        applyLiveMessage(queryClient, { type: 'drive_armed', drive_id: 'E:', identity });
        expect(queryClient.getQueryData(armedDrivesKey())).toEqual({ armed: { 'E:': identity, 'F:': identity } });
        applyLiveMessage(queryClient, { type: 'drive_armed', drive_id: 'F:', identity: null });
        expect(queryClient.getQueryData(armedDrivesKey())).toEqual({ armed: { 'E:': identity } });
    });

    it('replaces the parked discs with the list the server sends', () => {
        const queryClient = cache();
        applyLiveMessage(queryClient, { type: 'parked_discs', discs: [{ drive_id: 'E:', volume_label: 'ALIEN' }] });
        expect(queryClient.getQueryData(parkedDiscsKey())).toEqual({ discs: [{ drive_id: 'E:', volume_label: 'ALIEN' }] });
        expect(invalidated(queryClient, jobsKey())).toBe(false);
    });

    it('carries per-track rip progress and the failure text on the title', () => {
        const queryClient = cache();
        applyLiveMessage(queryClient, {
            type: 'title_update', job_id: 1, title_id: 10, state: 'ripping', actual_size_bytes: 2e9, expected_size_bytes: 4e9,
        } as never);
        expect(queryClient.getQueryData<Title[]>(titlesKey(1))![0]).toMatchObject({ actual_size_bytes: 2e9, expected_size_bytes: 4e9 });
        applyLiveMessage(queryClient, { type: 'title_update', job_id: 1, title_id: 10, state: 'failed', error: 'Read error' } as never);
        expect(queryClient.getQueryData<Title[]>(titlesKey(1))![0]).toMatchObject({ state: 'failed', error_message: 'Read error' });
    });

    it('refreshes the disc notes and free space after a phase change, once per burst, never on a progress tick', () => {
        const queryClient = cache();
        queryClient.setQueryData(discSummariesKey(), []);
        queryClient.setQueryData(storageKey(), { volumes: [] });
        applyLiveMessage(queryClient, { type: 'job_update', job_id: 1, progress_percent: 70 } as never);
        vi.advanceTimersByTime(1500);
        expect(invalidated(queryClient, discSummariesKey())).toBe(false);

        applyLiveMessage(queryClient, { type: 'job_update', job_id: 1, state: 'matching' } as never);
        applyLiveMessage(queryClient, { type: 'title_update', job_id: 1, title_id: 11, state: 'matched' } as never);
        expect(invalidated(queryClient, discSummariesKey())).toBe(false);
        vi.advanceTimersByTime(1500);
        expect(invalidated(queryClient, discSummariesKey())).toBe(true);
        expect(invalidated(queryClient, storageKey())).toBe(true);
    });

    it('a disc going in or out reloads the jobs and the drives', () => {
        const queryClient = cache();
        queryClient.setQueryData(drivesKey(), []);
        applyLiveMessage(queryClient, { type: 'drive_event', drive_id: 'E:', event: 'inserted', volume_label: 'X' });
        expect(invalidated(queryClient, jobsKey())).toBe(true);
        expect(invalidated(queryClient, drivesKey())).toBe(true);
    });
});
