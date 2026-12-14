import '@testing-library/jest-dom';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { card, job, renderHome, requests, stubServer } from './testing';

afterEach(() => vi.unstubAllGlobals());

const prompt = (kind: string, reason = '') => JSON.stringify({ kind, reason });
const posts = () => requests.filter((r) => r.method === 'POST');

describe('answering identity questions while a disc rips', () => {
    it('names a disc by hand through set-name, and the rip carries on', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/9/set-name', body: { status: 'ok', job_id: 9 } }]);
        await renderHome({ jobs: [job({ id: 9, state: 'ripping', volume_label: 'DVD_VIDEO', identity_prompt_json: prompt('name') })] });
        const item = await card('DVD_VIDEO');
        fireEvent.click(within(item).getByRole('button', { name: 'Needs a name: DVD_VIDEO' }));

        const dialog = await screen.findByRole('dialog', { name: 'Needs a name' });
        expect(dialog).toHaveTextContent('The rip carries on while you answer.');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Not on TMDB? Type the title' }));
        fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Home Movies' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'This is Home Movies' }));

        await waitFor(() => expect(posts()).toEqual([{ method: 'POST', path: '/api/jobs/9/set-name', body: { name: 'Home Movies', content_type: 'movie', season: null } }]));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(item).toHaveTextContent('Saved. Engram is looking at the disc again; the rip carries on.');
    });

    it('asks only the season when the show is known', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/4/set-name', body: { status: 'ok', job_id: 4 } }]);
        await renderHome({
            jobs: [job({ id: 4, state: 'ripping', content_type: 'tv', detected_title: 'Firefly', identity_prompt_json: prompt('season', 'No season on the label.') })],
        });
        const item = await card(/Firefly/);
        expect(item).toHaveTextContent('Engram knows the show but not the season.');
        fireEvent.click(within(item).getByRole('button', { name: /^Needs the season/ }));

        const dialog = await screen.findByRole('dialog', { name: 'Needs the season' });
        fireEvent.change(within(dialog).getByLabelText('Season'), { target: { value: '1' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'This is Firefly, season 1' }));
        await waitFor(() => expect(posts()).toEqual([{ method: 'POST', path: '/api/jobs/4/set-name', body: { name: 'Firefly', content_type: 'tv', season: 1 } }]));
    });

    it('offers the same-name shows to choose from, answered through re-identify', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/5/re-identify', body: { status: 're-identifying', job_id: 5 } }]);
        await renderHome({
            jobs: [
                job({
                    id: 5,
                    state: 'ripping',
                    content_type: 'tv',
                    detected_title: 'The Office',
                    identity_prompt_json: prompt('reidentify'),
                    candidates_json: JSON.stringify([
                        { tmdb_id: 2316, name: 'The Office', year: '2005' },
                        { tmdb_id: 2996, name: 'The Office', year: '2001' },
                    ]),
                }),
            ],
        });
        const item = await card(/The Office/);
        expect(item).toHaveTextContent('More than one show or film has this name.');
        fireEvent.click(within(item).getByRole('button', { name: /^Check the title/ }));
        const dialog = await screen.findByRole('dialog', { name: 'Check the title' });
        fireEvent.click(within(dialog).getByRole('radio', { name: /The Office 2001/ }));
        fireEvent.click(within(dialog).getByRole('button', { name: 'This is The Office (2001), all seasons' }));
        await waitFor(() =>
            expect(posts()).toEqual([
                {
                    method: 'POST',
                    path: '/api/jobs/5/re-identify',
                    body: { title: 'The Office', content_type: 'tv', season: null, all_seasons: true, tmdb_id: 2996 },
                },
            ]),
        );
    });

    it('"Wrong title?" on a ripping disc re-identifies it, and shows the server\'s refusal in place', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/2/re-identify', status: 409, body: { detail: 'The rip already finished.' } }]);
        await renderHome({ jobs: [job({ id: 2, state: 'ripping', tmdb_name: 'Alien', detected_title: 'Alien' })] });
        const item = await card('Alien');
        fireEvent.click(within(item).getByRole('button', { name: 'Wrong title? Identify Alien again' }));

        const dialog = await screen.findByRole('dialog', { name: 'Wrong title?' });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Not on TMDB? Type the title' }));
        fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Aliens' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'This is Aliens' }));

        await waitFor(() =>
            expect(posts()).toEqual([{ method: 'POST', path: '/api/jobs/2/re-identify', body: { title: 'Aliens', content_type: 'movie', season: null, tmdb_id: null } }]),
        );
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('The rip already finished.');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Not now' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it.each([
        ['identifying', job({ id: 1, state: 'identifying', volume_label: 'NEW', identity_prompt_json: prompt('name') })],
        ['matching', job({ id: 1, state: 'matching', volume_label: 'NEW' })],
        ['review', job({ id: 1, state: 'review_needed', volume_label: 'NEW', review_reason: 'Two feature-length tracks.' })],
    ])('offers neither while %s (the server refuses there, or review has its own)', async (_, disc) => {
        stubServer();
        await renderHome({ jobs: [disc] });
        const item = await card('NEW');
        expect(within(item).queryByRole('button', { name: /Wrong title/ })).not.toBeInTheDocument();
        expect(within(item).queryByTestId('identity-question')).not.toBeInTheDocument();
    });
});
