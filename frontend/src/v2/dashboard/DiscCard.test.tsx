import '@testing-library/jest-dom';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rosterQuery } from '../api/queries';
import { applyLiveMessage } from '../live/applyLiveMessage';
import { card, job, renderHome, requests, stubServer, title } from './testing';

afterEach(() => vi.unstubAllGlobals());

const HOLD = "Holding before the rip. Skip the tracks you don't want, then start the rip.";

describe('disc cards, one per phase', () => {
    it.each([
        ['identifying', job({ id: 1, state: 'identifying', volume_label: 'NEW_DISC' }), 'NEW_DISC', 'Identifying'],
        ['ripping', job({ id: 2, state: 'ripping', tmdb_name: 'Alien', tmdb_year: 1979, progress_percent: 40 }), 'Alien (1979)', 'Ripping · 40%'],
        ['matching', job({ id: 3, state: 'matching', content_type: 'tv', detected_title: 'Firefly', detected_season: 1 }), 'Firefly · Season 1', 'Matching'],
        ['organizing', job({ id: 4, state: 'organizing', tmdb_name: 'Heat' }), 'Heat', 'Adding to library'],
        ['finished', job({ id: 5, state: 'completed', tmdb_name: 'Ran' }), 'Ran', 'In library'],
        ['failed', job({ id: 6, state: 'failed', tmdb_name: 'Brazil', error_message: 'MakeMKV could not read the disc' }), 'Brazil', 'MakeMKV could not read the disc'],
        ['review', job({ id: 7, state: 'review_needed', tmdb_name: 'Fargo', review_reason: 'Two feature-length tracks.' }), 'Fargo', 'Two feature-length tracks.'],
        ['held', job({ id: 8, state: 'review_needed', tmdb_name: 'Tron', review_reason: HOLD }), 'Tron', 'Waiting for you to start the rip'],
        ['needs-name', job({ id: 9, state: 'review_needed', volume_label: 'DVD_VIDEO', review_reason: 'Disc label unreadable' }), 'DVD_VIDEO', 'Needs a name'],
        ['waiting', job({ id: 10, state: 'idle', volume_label: 'QUEUED' }), 'QUEUED', 'Waiting'],
    ])('%s', async (phase, disc, name, text) => {
        stubServer();
        await renderHome({ jobs: [disc] });
        const item = await card(name);
        expect(item).toHaveAttribute('data-phase', phase);
        expect(item).toHaveTextContent(text);
    });

    it('a ripping disc waiting on a name asks for it on the card', async () => {
        stubServer();
        await renderHome({
            jobs: [job({ id: 9, state: 'ripping', volume_label: 'DVD_VIDEO', identity_prompt_json: JSON.stringify({ kind: 'name', reason: 'x' }) })],
        });
        const item = await card('DVD_VIDEO');
        expect(item).toHaveTextContent('Needs a name (still ripping)');
        expect(within(item).getByTestId('identity-question')).toHaveTextContent('Engram keeps ripping while it waits.');
        expect(within(item).getByRole('button', { name: 'Needs a name: DVD_VIDEO' })).toHaveTextContent('Name it');
        expect(within(item).queryByRole('button', { name: /Wrong title/ })).not.toBeInTheDocument();
    });

    it('a disc in review waiting on a name links to its review page', async () => {
        stubServer();
        await renderHome({ jobs: [job({ id: 9, state: 'review_needed', volume_label: 'DVD_VIDEO', review_reason: 'Disc label unreadable' })] });
        const item = await card('DVD_VIDEO');
        expect(within(item).getByRole('link', { name: 'Needs a name' })).toHaveAttribute('href', '/review/9');
        expect(within(item).queryByTestId('identity-question')).not.toBeInTheDocument();
    });

    it('a review card links to review and says whether the disc has been read', async () => {
        stubServer();
        await renderHome({
            jobs: [job({ id: 7, state: 'review_needed', tmdb_name: 'Fargo' })],
            titles: { 7: [title({ id: 70, job_id: 7, state: 'review' })] },
        });
        const item = await card('Fargo');
        expect(within(item).getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/review/7');
        expect(item).toHaveTextContent('Already ripped. The disc is no longer read unless you re-rip a track.');
    });

    it('a failed disc says what went wrong, which tracks failed, and what to do next', async () => {
        stubServer();
        await renderHome({
            jobs: [job({ id: 6, state: 'failed', tmdb_name: 'Brazil', error_message: 'Rip stalled on track 2' })],
            titles: { 6: [title({ id: 60, job_id: 6, state: 'failed', match_details: JSON.stringify({ reason: 'Read error at 43%' }) })] },
            recovery: { 6: { can_retry: false, reason: 'No ripped files in staging.' } },
        });
        const item = await card('Brazil');
        expect(item).toHaveTextContent('Rip stalled on track 2');
        expect(item).toHaveTextContent('1 track did not rip.');
        expect(item).toHaveTextContent("Clean the disc and put it back in: Engram rips it again as a new disc. It can't retry from the ripped files (No ripped files in staging).");
        fireEvent.click(within(item).getByRole('button', { name: 'Show 1 track' }));
        expect(item).toHaveTextContent('Read error at 43%');
    });

    it('warns on a repeat disc in every phase, linking to the earlier rip', async () => {
        stubServer();
        const repeat = {
            earlier_job_id: 3,
            earlier_at: '2026-12-03T12:00:00',
            earlier_name: 'Blade Runner (1982)',
            earlier_state: 'completed',
            tracks_in_library: 1,
            tracks_seen_before: 2,
            total_tracks: 3,
        };
        await renderHome({
            jobs: [job({ id: 8, state: 'ripping', tmdb_name: 'Blade Runner' }), job({ id: 9, state: 'completed', volume_label: 'BR_AGAIN' })],
            summaries: [
                { job_id: 8, repeat, bytes_to_rip: 0, space_warning: null },
                { job_id: 9, repeat, bytes_to_rip: 0, space_warning: null },
            ],
        });
        for (const name of ['Blade Runner', 'BR_AGAIN']) {
            const item = await card(name);
            expect(item).toHaveTextContent('Already added on 3 Dec as Blade Runner (1982): 1 of 3 tracks are in the library.');
            expect(within(item).getByRole('link', { name: 'See the earlier rip' })).toHaveAttribute('href', '/history/3');
        }
    });

    it('warns when the rest of the rip will not fit', async () => {
        stubServer();
        await renderHome({
            jobs: [job({ id: 2, state: 'ripping', tmdb_name: 'Big' })],
            summaries: [{ job_id: 2, repeat: null, bytes_to_rip: 60e9, space_warning: { role: 'staging', needed_bytes: 60e9, free_bytes: 50e9 } }],
        });
        expect(await card('Big')).toHaveTextContent('Not enough space: the rest of this disc needs 60.0 GB, but staging has 50.0 GB free.');
    });
});

describe('tracks', () => {
    it('shows each track: progress, what it matched (code and name), skips explained, errors', async () => {
        stubServer();
        const { queryClient } = await renderHome({
            jobs: [job({ id: 1, state: 'ripping', content_type: 'tv', detected_title: 'Firefly', detected_season: 1, total_titles: 4 })],
            titles: {
                1: [
                    title({ id: 10, title_index: 0, state: 'ripping', actual_size_bytes: 2e9, expected_size_bytes: 4e9 }),
                    title({ id: 11, title_index: 1, state: 'matched', matched_episode: 'S01E02', match_confidence: 0.91 }),
                    title({ id: 12, title_index: 2, state: 'matching' }),
                    title({
                        id: 13,
                        title_index: 3,
                        state: 'skipped',
                        match_details: JSON.stringify({ auto_skipped: true, reason: 'Too short to be an episode' }),
                    }),
                ],
            },
        });
        queryClient.setQueryData(rosterQuery(1).queryKey, {
            available: true,
            episodes: [{ episode_code: 'S01E02', episode_number: 2, name: 'The Train Job', assigned_title_ids: [11], status: 'assigned' }],
        });
        const item = await card('Firefly · Season 1');
        fireEvent.click(within(item).getByRole('button', { name: 'Show 4 tracks' }));
        const tracks = within(item).getByRole('list', { name: 'Tracks' });
        expect(tracks).toHaveTextContent('Ripping · 50%');
        expect(tracks).toHaveTextContent('2.0 GB of 4.0 GB');
        await waitFor(() => expect(tracks).toHaveTextContent('S01E02 · The Train Job'));
        expect(tracks).toHaveTextContent('91% sure');
        expect(tracks).toHaveTextContent('Skipped by Engram: Too short to be an episode');
        expect(item).toHaveTextContent('Engram skipped 1 track before the rip');
        // No figure yet while matching: a barber pole, not an empty bar.
        const bars = within(tracks).getAllByRole('progressbar');
        expect(bars[0]).toHaveAttribute('aria-valuenow', '50');
        expect(bars[1].querySelector('[data-indeterminate]')).not.toBeNull();
        expect(item).toHaveTextContent('Ripped 2 of 3 · matched 1 of 3');
    });
});

describe('a track being worked on', () => {
    const matchingDisc = () =>
        renderHome({
            jobs: [job({ id: 1, state: 'matching', content_type: 'tv', detected_title: 'Firefly', detected_season: 1, total_titles: 2 })],
            titles: {
                1: [
                    title({ id: 10, title_index: 0, state: 'matching', activity: { phase: 'sampling', percent: 40, phase_elapsed_seconds: 9, source: 'matching' } } as never),
                    title({ id: 11, title_index: 1, state: 'matching' }),
                ],
            },
        });
    const rowOf = (item: HTMLElement, id: number) => item.querySelector<HTMLElement>(`[data-track="${id}"]`)!;

    it('spins on its row with the step the server reports; a track waiting its turn does not', async () => {
        stubServer();
        await matchingDisc();
        const item = await card('Firefly · Season 1');
        fireEvent.click(within(item).getByRole('button', { name: 'Show 2 tracks' }));

        const step = within(rowOf(item, 10)).getByRole('status');
        expect(step).toHaveTextContent('Transcribing samples 40%');
        expect(step).toHaveAttribute('data-activity', 'sampling');
        expect(step.querySelector('[data-spinner]')).not.toBeNull();
        expect(within(rowOf(item, 10)).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');

        expect(rowOf(item, 11)).toHaveTextContent('Matching');
        expect(within(rowOf(item, 11)).queryByRole('status')).toBeNull();
        expect(rowOf(item, 11).querySelector('[data-spinner]')).toBeNull();
    });

    it('follows the steps live and clears when the track is matched', async () => {
        stubServer();
        const { queryClient } = await matchingDisc();
        const item = await card('Firefly · Season 1');
        fireEvent.click(within(item).getByRole('button', { name: 'Show 2 tracks' }));

        applyLiveMessage(queryClient, {
            type: 'title_activity', job_id: 1, title_id: 10,
            activity: { phase: 'asking_ai', percent: null, phase_elapsed_seconds: 0, source: 'matching' },
        } as never);
        await waitFor(() => expect(within(rowOf(item, 10)).getByRole('status')).toHaveTextContent('Asking AI'));

        applyLiveMessage(queryClient, { type: 'title_activity', job_id: 1, title_id: 10, activity: null } as never);
        applyLiveMessage(queryClient, {
            type: 'title_update', job_id: 1, title_id: 10, state: 'matched', matched_episode: 'S01E01', match_confidence: 0.9,
        } as never);
        await waitFor(() => expect(within(rowOf(item, 10)).queryByRole('status')).toBeNull());
        expect(rowOf(item, 10).querySelector('[data-spinner]')).toBeNull();
        expect(rowOf(item, 10)).toHaveTextContent('90% sure');
    });
});

describe('disc actions', () => {
    it('cancel asks first, safe choice focused, Escape keeps the disc', async () => {
        stubServer();
        await renderHome({ jobs: [job({ id: 2, state: 'ripping', tmdb_name: 'Alien' })] });
        const item = await card('Alien');
        fireEvent.click(within(item).getByRole('button', { name: 'Cancel Alien' }));
        const dialog = await screen.findByRole('dialog', { name: 'Cancel this disc?' });
        await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Keep going' })).toHaveFocus());
        fireEvent.keyDown(dialog, { key: 'Escape' });
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(requests.filter((r) => r.method === 'POST')).toEqual([]);
    });

    it('cancel sends the request once confirmed and says so', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/2/cancel', body: { status: 'cancelled', job_id: 2 } }]);
        await renderHome({ jobs: [job({ id: 2, state: 'ripping', tmdb_name: 'Alien' })] });
        const item = await card('Alien');
        fireEvent.click(within(item).getByRole('button', { name: 'Cancel Alien' }));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel disc' }));
        await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent('Cancelled.'));
        expect(requests).toContainEqual(expect.objectContaining({ method: 'POST', path: '/api/jobs/2/cancel' }));
    });

    it("shows the server's reason when an action is refused", async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/2/eject', status: 409, body: { detail: 'Job is not reading a disc' } }]);
        await renderHome({ jobs: [job({ id: 2, state: 'ripping', tmdb_name: 'Alien' })] });
        const item = await card('Alien');
        fireEvent.click(within(item).getByRole('button', { name: 'Eject Alien and keep finished tracks' }));
        fireEvent.click(within(await screen.findByRole('dialog', { name: 'Eject the disc?' })).getByRole('button', { name: 'Eject' }));
        await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent('Could not eject: Job is not reading a disc'));
    });

    it('eject says when the tray would not open', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/2/eject', body: { ejected: false, action: 'released', job_id: 2 } }]);
        await renderHome({ jobs: [job({ id: 2, state: 'ripping', tmdb_name: 'Alien' })] });
        const item = await card('Alien');
        fireEvent.click(within(item).getByRole('button', { name: 'Eject Alien and keep finished tracks' }));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Eject' }));
        await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent("Ripping stopped, but the drive wouldn't open."));
    });

    it('an imported disc offers no eject', async () => {
        stubServer();
        await renderHome({ jobs: [job({ id: 2, state: 'ripping', tmdb_name: 'Alien', drive_id: 'import' })] });
        const item = await card('Alien');
        expect(within(item).queryByRole('button', { name: /Eject/ })).toBeNull();
    });

    it('a held rip: skip a track, then start the rip', async () => {
        stubServer([
            { method: 'POST', path: '/api/jobs/8/titles/80/skip-rip', body: { status: 'skipped' } },
            { method: 'POST', path: '/api/jobs/8/start', body: { status: 'started', job_id: 8 } },
        ]);
        await renderHome({
            jobs: [job({ id: 8, state: 'review_needed', tmdb_name: 'Tron', review_reason: HOLD, total_titles: 2 })],
            titles: { 8: [title({ id: 80, job_id: 8, title_index: 0 }), title({ id: 81, job_id: 8, title_index: 1 })] },
        });
        const item = await card('Tron');
        expect(item).toHaveTextContent('Nothing ripped yet. Leave the disc in the drive');
        fireEvent.click(within(item).getByRole('button', { name: 'Skip track 1' }));
        await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent('Track 1 will not be ripped.'));
        fireEvent.click(within(item).getByRole('button', { name: 'Start the rip of Tron' }));
        await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent('Rip started.'));
        expect(requests.filter((r) => r.method === 'POST').map((r) => r.path)).toEqual([
            '/api/jobs/8/titles/80/skip-rip',
            '/api/jobs/8/start',
        ]);
    });

    it('a held rip with every track skipped cannot start, and says why', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/8/titles/80/unskip-rip', status: 400, body: { detail: 'No longer un-skippable' } }]);
        await renderHome({
            jobs: [job({ id: 8, state: 'review_needed', tmdb_name: 'Tron', review_reason: HOLD })],
            titles: { 8: [title({ id: 80, job_id: 8, state: 'skipped' })] },
        });
        const item = await card('Tron');
        expect(within(item).getByRole('button', { name: 'Nothing to rip: un-skip a track' })).toBeDisabled();
        fireEvent.click(within(item).getByRole('button', { name: 'Un-skip track 1' }));
        await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent('Could not un-skip track 1: No longer un-skippable'));
    });

    it('retry a failed disc from its ripped files, after confirming', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/6/retry-from-staging', body: { job_id: 12, retried_from: 6 } }]);
        await renderHome({
            jobs: [job({ id: 6, state: 'failed', tmdb_name: 'Brazil', error_message: 'Matching crashed' })],
            recovery: { 6: { can_retry: true, reason: null } },
        });
        const item = await card('Brazil');
        expect(item).toHaveTextContent('Try again from the files already ripped.');
        fireEvent.click(within(item).getByRole('button', { name: 'Try Brazil again from the ripped files' }));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Try again' }));
        await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent('Trying again from the ripped files as disc #12.'));
    });

    it('force is offered on a stuck disc, after confirming', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/3/advance', body: { status: 'advanced' } }]);
        await renderHome({ jobs: [job({ id: 3, state: 'matching', tmdb_name: 'Heat', looks_stuck: true, stalled_for_seconds: 600 })] });
        const item = await card('Heat');
        expect(item).toHaveTextContent('No progress for 10 min. It may be stuck.');
        fireEvent.click(within(item).getByRole('button', { name: 'Force Heat to its next step' }));
        fireEvent.click(within(await screen.findByRole('dialog', { name: 'Force the next step?' })).getByRole('button', { name: 'Force next step' }));
        await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent('Moved on to the next step.'));
    });

    it('a damaged track can be re-ripped', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/7/titles/70/rerip', body: { status: 'reripping' } }]);
        await renderHome({
            jobs: [job({ id: 7, state: 'review_needed', tmdb_name: 'Fargo' })],
            titles: {
                7: [title({ id: 70, job_id: 7, state: 'review', match_details: JSON.stringify({ error: 'rip_stalled', message: 'The rip stalled at 80%.' }) })],
            },
        });
        const item = await card('Fargo');
        fireEvent.click(within(item).getByRole('button', { name: 'Show 1 track' }));
        expect(item).toHaveTextContent('The rip stalled at 80%.');
        fireEvent.click(within(item).getByRole('button', { name: 'Re-rip track 1' }));
        await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent('Ripping track 1 again.'));
    });
});

describe('tracks already in the library (rip only what is missing)', () => {
    const inLibrary = (episode: string, jobId: number | null = 78) =>
        JSON.stringify({
            reason: `Already in the library: ${episode}${jobId ? ` (from job ${jobId})` : ''}`,
            skipped: true,
            auto_skipped: true,
            already_in_library: { evidence: jobId ? 'same_disc' : 'discdb', episode, library_path: `/tv/Show - ${episode}.mkv`, job_id: jobId },
        });

    it('before the rip: says so with the episode and the earlier job, and offers Rip anyway', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/8/titles/81/unskip-rip', body: { status: 'pending' } }]);
        await renderHome({
            jobs: [job({ id: 8, state: 'review_needed', content_type: 'tv', detected_title: 'Firefly', detected_season: 1, review_reason: HOLD, total_titles: 2 })],
            titles: {
                8: [
                    title({ id: 80, job_id: 8, title_index: 0 }),
                    title({ id: 81, job_id: 8, title_index: 1, state: 'skipped', is_selected: false, match_details: inLibrary('S01E02') }),
                ],
            },
        });
        const item = await card('Firefly · Season 1');
        const row = within(item).getByRole('list', { name: 'Tracks' }).querySelector('[data-track="81"]') as HTMLElement;
        expect(row).toHaveTextContent('Already in the library');
        expect(row).toHaveTextContent('S01E02, added by job 78');
        expect(within(row).getByRole('link', { name: 'job 78' })).toHaveAttribute('href', '/history/78');
        expect(row).not.toHaveTextContent('Skipped by Engram');
        expect(item).toHaveTextContent('Engram skipped 1 track before the rip: Already in the library.');
        fireEvent.click(within(row).getByRole('button', { name: 'Rip track 2 anyway' }));
        await waitFor(() => expect(within(item).getByRole('status')).toHaveTextContent('Track 2 will be ripped.'));
        expect(requests).toContainEqual(expect.objectContaining({ method: 'POST', path: '/api/jobs/8/titles/81/unskip-rip' }));
    });

    it('TheDiscDB evidence names the episode without a job link', async () => {
        stubServer();
        await renderHome({
            jobs: [job({ id: 8, state: 'review_needed', content_type: 'tv', detected_title: 'Firefly', detected_season: 1, review_reason: HOLD })],
            titles: { 8: [title({ id: 81, job_id: 8, title_index: 1, state: 'skipped', match_details: inLibrary('S01E03', null) })] },
        });
        const row = (await card('Firefly · Season 1')).querySelector('[data-track="81"]') as HTMLElement;
        expect(row).toHaveTextContent('S01E03');
        expect(within(row).queryByRole('link')).toBeNull();
        expect(within(row).getByRole('button', { name: 'Rip track 2 anyway' })).toBeEnabled();
    });

    it('while ripping: says so, but offers no Rip anyway (the rip already has its tracks)', async () => {
        stubServer();
        await renderHome({
            jobs: [job({ id: 2, state: 'ripping', content_type: 'tv', detected_title: 'Firefly', detected_season: 1, total_titles: 2 })],
            titles: {
                2: [
                    title({ id: 20, job_id: 2, title_index: 0, state: 'ripping' }),
                    title({ id: 21, job_id: 2, title_index: 1, state: 'skipped', match_details: inLibrary('S01E02') }),
                ],
            },
        });
        const item = await card('Firefly · Season 1');
        fireEvent.click(within(item).getByRole('button', { name: 'Show 2 tracks' }));
        const row = within(item).getByRole('list', { name: 'Tracks' }).querySelector('[data-track="21"]') as HTMLElement;
        expect(row).toHaveTextContent('Already in the library');
        expect(within(row).queryByRole('button', { name: /anyway|Un-skip/ })).toBeNull();
    });

    it('a finished disc with nothing to rip says so', async () => {
        stubServer();
        await renderHome({
            jobs: [job({ id: 5, state: 'completed', tmdb_name: 'Firefly', review_reason: 'Nothing to rip: everything on this disc is already in the library.' })],
        });
        const item = await card('Firefly');
        expect(item).toHaveAttribute('data-phase', 'finished');
        expect(item).toHaveTextContent('Nothing to rip: everything on this disc is already in the library.');
    });
});
