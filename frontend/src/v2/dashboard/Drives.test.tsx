import '@testing-library/jest-dom';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHome, requests, stubServer } from './testing';

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

const SEARCH = {
    method: 'GET',
    path: '/api/tmdb/search',
    body: {
        results: [
            { tmdb_id: 1437, name: 'Firefly', year: '2002', type: 'tv', poster_path: null },
            { tmdb_id: 16320, name: 'Serenity', year: '2005', type: 'movie', poster_path: null },
        ],
    },
};
const ARM = { method: 'POST', path: '/api/manual/arm', body: { status: 'armed', drive_id: 'E:' } };

async function openArm() {
    await renderHome({ jobs: [], drives: ['E:'] });
    const drives = await screen.findByRole('region', { name: 'Drives' });
    fireEvent.click(within(drives).getByRole('button', { name: 'Arm drive E: for the next disc' }));
    return { drives, dialog: await screen.findByRole('dialog', { name: 'Arm drive E:' }) };
}

const armRequest = () => requests.find((r) => r.method === 'POST' && r.path === '/api/manual/arm')?.body;

describe('arming a drive with TMDB search', () => {
    it('lists TMDB matches for the typed title and arms with the picked one', async () => {
        stubServer([SEARCH, ARM]);
        const { drives, dialog } = await openArm();
        fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'firef' } });
        const matches = await within(dialog).findByRole('list', { name: 'TMDB matches' });
        expect(requests.some((r) => r.path === '/api/tmdb/search?query=firef')).toBe(true);
        fireEvent.click(within(matches).getByRole('button', { name: 'Firefly (2002) · TV show' }));
        expect(within(dialog).getByLabelText('Title')).toHaveValue('Firefly');
        expect(within(dialog).getByTestId('arm.tmdb-pick')).toHaveTextContent('TMDB: Firefly (2002) · TV show');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Arm drive' }));
        await waitFor(() => expect(within(drives).getByRole('status')).toHaveTextContent('Drive E: is armed.'));
        expect(armRequest()).toEqual({ drive_id: 'E:', title: 'Firefly', content_type: 'tv', season: 1, disc_number: null, tmdb_id: 1437 });
    });

    it('takes the type from the pick, and a film has no season', async () => {
        stubServer([SEARCH, ARM]);
        const { dialog } = await openArm();
        fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'seren' } });
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Serenity (2005) · Movie' }));
        expect(within(dialog).getByRole('radio', { name: 'Movie' })).toBeChecked();
        expect(within(dialog).queryByLabelText('Season')).toBeNull();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Arm drive' }));
        await waitFor(() => expect(armRequest()).toBeDefined());
        expect(armRequest()).toEqual({ drive_id: 'E:', title: 'Serenity', content_type: 'movie', season: null, disc_number: null, tmdb_id: 16320 });
    });

    it('drops the pick when the title is edited or the type is switched', async () => {
        stubServer([SEARCH, ARM]);
        const { dialog } = await openArm();
        fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'firef' } });
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Firefly (2002) · TV show' }));
        fireEvent.click(within(dialog).getByRole('radio', { name: 'Movie' }));
        expect(within(dialog).queryByTestId('arm.tmdb-pick')).toBeNull();
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Firefly (2002) · TV show' }));
        fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Firefly extras' } });
        expect(within(dialog).queryByTestId('arm.tmdb-pick')).toBeNull();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Arm drive' }));
        await waitFor(() => expect(armRequest()).toBeDefined());
        expect(armRequest()).toMatchObject({ title: 'Firefly extras', tmdb_id: null });
    });

    it('still arms with a typed title when TMDB has no match', async () => {
        stubServer([{ ...SEARCH, body: { results: [] } }, ARM]);
        const { dialog } = await openArm();
        fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Home videos' } });
        expect(await within(dialog).findByText('No TMDB match. The typed title is still used.')).toBeInTheDocument();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Arm drive' }));
        await waitFor(() => expect(armRequest()).toBeDefined());
        expect(armRequest()).toMatchObject({ title: 'Home videos', tmdb_id: null });
    });

    it('says so when the search fails, and still arms', async () => {
        stubServer([{ ...SEARCH, status: 503, body: { detail: 'TMDB is not set up' } }, ARM]);
        const { dialog } = await openArm();
        fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Alien' } });
        expect(await within(dialog).findByText(/TMDB search failed \(TMDB is not set up\)/)).toBeInTheDocument();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Arm drive' }));
        await waitFor(() => expect(armRequest()).toMatchObject({ title: 'Alien', tmdb_id: null }));
    });
});
