import '@testing-library/jest-dom';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discEpisodesLabel, episodeOption, parseDiscEpisodes } from './discEpisodes';
import { card, job, renderHome, requests, stubServer, type FakeRoute } from './testing';

afterEach(() => vi.unstubAllGlobals());

const config = (on: boolean): FakeRoute => ({ path: '/api/config', body: { disc_episode_entry: on } });
const firefly = (extra = {}) => job({ id: 3, state: 'ripping', content_type: 'tv', detected_title: 'Firefly', detected_season: 1, tmdb_id: 1437, ...extra });
const episode = (n: number, extra = {}) => ({ episode_code: `S01E0${n}`, episode_number: n, name: `Ep ${n}`, status: 'off', assigned_title_ids: [], ...extra });
const roster: FakeRoute = {
    path: '/api/jobs/3/season-roster',
    body: {
        available: true,
        season_number: 1,
        episodes: [
            episode(1, { filed_by: [{ job_id: 1, disc_number: 1 }] }),
            episode(2, { filed_by: [{ job_id: 1, disc_number: 1 }] }),
            episode(3),
            episode(4),
        ],
    },
};
const writes = () => requests.filter((r) => (r.method === 'PUT' || r.method === 'POST') && r.path.startsWith('/api/jobs/'));

async function open(routes: FakeRoute[], disc = firefly()) {
    stubServer(routes);
    await renderHome({ jobs: [disc] });
    const item = await card(/Firefly/);
    fireEvent.click(await within(item).findByRole('button', { name: /^Episodes on disc: not set/ }));
    return { item, dialog: await screen.findByRole('dialog', { name: 'Episodes on disc' }) };
}

describe('episodes on disc', () => {
    it('picks first and last from the season, marking episodes already in the library', async () => {
        const { item, dialog } = await open([
            config(true),
            roster,
            { method: 'PUT', path: '/api/jobs/3/disc-episodes', body: { disc_episodes_json: '[3,4]', label: 'Episodes 3-4' } },
        ]);
        const firstPick = await within(dialog).findByRole('combobox', { name: 'First episode' });
        expect(within(firstPick).getByRole('option', { name: 'E01 · Ep 1 ✓ have (Disc 1)' })).toBeInTheDocument();
        expect(within(firstPick).getByRole('option', { name: 'E03 · Ep 3' })).toBeInTheDocument();
        expect(dialog).toHaveTextContent('Season 1 has 4 episodes: E01 · Ep 1 to E04 · Ep 4. You already have 2 of them (marked ✓ have).');

        fireEvent.change(firstPick, { target: { value: '3' } });
        const lastPick = within(dialog).getByLabelText('Last episode');
        expect(within(lastPick).queryByRole('option', { name: /E02/ })).not.toBeInTheDocument();
        fireEvent.change(lastPick, { target: { value: '4' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

        await waitFor(() => expect(writes()).toEqual([{ method: 'PUT', path: '/api/jobs/3/disc-episodes', body: { first: 3, last: 4 } }]));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(item).toHaveTextContent('Episodes on disc saved. Tracks matched from now on use them.');
    });

    it('re-identifies first when the season changes, and takes typed numbers when the season has no list', async () => {
        const { dialog } = await open([
            config(true),
            { path: '/api/jobs/3/season-roster', body: { available: false } },
            { method: 'POST', path: '/api/jobs/3/re-identify', body: { status: 're-identifying' } },
            { method: 'PUT', path: '/api/jobs/3/disc-episodes', body: { disc_episodes_json: '[5]' } },
        ]);
        fireEvent.change(within(dialog).getByLabelText('Season'), { target: { value: '2' } });
        expect(await within(dialog).findByText("Couldn't look up season 2's episodes. Type the numbers instead.")).toBeInTheDocument();
        fireEvent.change(within(dialog).getByLabelText('First episode'), { target: { value: '5' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
        await waitFor(() =>
            expect(writes()).toEqual([
                { method: 'POST', path: '/api/jobs/3/re-identify', body: { title: 'Firefly', content_type: 'tv', season: 2, tmdb_id: 1437 } },
                { method: 'PUT', path: '/api/jobs/3/disc-episodes', body: { first: 5, last: 5 } },
            ]),
        );
    });

    it("checks the range before sending, and shows the server's refusal in place", async () => {
        const { dialog } = await open([
            config(true),
            { path: '/api/jobs/3/season-roster', body: { available: false } },
            { method: 'PUT', path: '/api/jobs/3/disc-episodes', status: 422, body: { detail: [{ msg: 'Value error, A disc holds at most 12 episodes' }] } },
        ]);
        fireEvent.change(within(dialog).getByLabelText('First episode'), { target: { value: '8' } });
        fireEvent.change(within(dialog).getByLabelText('Last episode'), { target: { value: '5' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('The last episode comes before the first.');
        expect(writes()).toEqual([]);

        fireEvent.change(within(dialog).getByLabelText('Last episode'), { target: { value: '40' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
        await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent(/^A disc holds at most 12 episodes$/));
    });

    it('shows the saved range on the card and can clear it', async () => {
        stubServer([config(true), roster, { method: 'PUT', path: '/api/jobs/3/disc-episodes', body: { disc_episodes_json: null } }]);
        await renderHome({ jobs: [firefly({ disc_episodes_json: '[3,4]' })] });
        const item = await card(/Firefly/);
        fireEvent.click(await within(item).findByRole('button', { name: /^Episodes on disc: S01 · E03–E04/ }));
        const dialog = await screen.findByRole('dialog', { name: 'Episodes on disc' });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Clear' }));
        await waitFor(() => expect(writes()).toEqual([{ method: 'PUT', path: '/api/jobs/3/disc-episodes', body: { first: null, last: null } }]));
    });

    it.each([
        ['the setting is off', [config(false)], firefly()],
        ['a movie', [config(true)], job({ id: 3, state: 'ripping', content_type: 'movie', detected_title: 'Firefly' })],
        ['a finished disc', [config(true)], firefly({ state: 'completed' })],
    ])('is not offered when %s', async (_, routes, disc) => {
        stubServer(routes);
        await renderHome({ jobs: [disc] });
        const item = await card(/Firefly/);
        await waitFor(() => expect(requests.some((r) => r.path === '/api/config')).toBe(true));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(within(item).queryByRole('button', { name: /^Episodes on disc/ })).not.toBeInTheDocument();
    });
});

describe('disc episode helpers', () => {
    it('reads the stored range and words it for the card', () => {
        expect(parseDiscEpisodes('[8,5,6,7]')).toEqual([5, 6, 7, 8]);
        expect(parseDiscEpisodes('nope')).toBeNull();
        expect(discEpisodesLabel('[5,6,7,8]', 1)).toBe('S01 · E05–E08');
        expect(discEpisodesLabel('[3]')).toBe('E03');
        expect(discEpisodesLabel(null, 1)).toBeNull();
    });

    it('marks an episode another disc added, and one already on this disc', () => {
        const base = { episode_code: 'S01E05', episode_number: 5, name: 'Ep', assigned_title_ids: [] };
        expect(episodeOption({ ...base, status: 'assigned', filed_by: [{ job_id: 9, volume_label: 'FF_D2' }] })).toBe('E05 · Ep  ✓ have (FF_D2), on this disc');
    });
});
