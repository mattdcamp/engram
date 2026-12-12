import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobsKey, type Job } from '../api/queries';
import { DiscNote } from './DiscNote';

const sent: { path: string; body: unknown }[] = [];

function show(note: string | null, status = 200) {
    vi.stubGlobal('fetch', async (request: Request) => {
        const body = (await request.json()) as { note: string };
        sent.push({ path: new URL(request.url).pathname, body });
        const answer = status === 200 ? { job_id: 7, note: body.note.trim() || null } : { detail: 'The database is locked' };
        return new Response(JSON.stringify(answer), { status, headers: { 'Content-Type': 'application/json' } });
    });
    const queryClient = new QueryClient();
    queryClient.setQueryData(jobsKey(), [{ id: 7, note }, { id: 8, note: 'Other disc' }] as Job[]);
    render(
        <QueryClientProvider client={queryClient}>
            <DiscNote jobId={7} note={note} />
        </QueryClientProvider>,
    );
    return queryClient;
}

afterEach(() => {
    vi.unstubAllGlobals();
    sent.length = 0;
});

describe('a note on a disc', () => {
    it('is added, saved to the server, and put in the disc list the page holds', async () => {
        const queryClient = show(null);
        fireEvent.click(screen.getByRole('button', { name: 'Add a note' }));
        expect(screen.getByRole('button', { name: 'Save note' })).toBeDisabled();
        fireEvent.change(screen.getByLabelText('Note on this disc'), { target: { value: 'Scratched, skips at 40 min' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save note' }));

        await waitFor(() => expect(screen.queryByLabelText('Note on this disc')).toBeNull());
        expect(sent).toEqual([{ path: '/api/jobs/7/note', body: { note: 'Scratched, skips at 40 min' } }]);
        expect(queryClient.getQueryData<Job[]>(jobsKey())).toEqual([
            { id: 7, note: 'Scratched, skips at 40 min' },
            { id: 8, note: 'Other disc' },
        ]);
    });

    it('shows the note, and cancelling an edit changes nothing', () => {
        show('Borrowed from Sam');
        expect(screen.getByText('Note: Borrowed from Sam')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Edit note' }));
        expect(screen.getByLabelText('Note on this disc')).toHaveValue('Borrowed from Sam');
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.getByText('Note: Borrowed from Sam')).toBeInTheDocument();
        expect(sent).toEqual([]);
    });

    it('keeps what was typed and says why when the server refuses', async () => {
        show(null, 500);
        fireEvent.click(screen.getByRole('button', { name: 'Add a note' }));
        fireEvent.change(screen.getByLabelText('Note on this disc'), { target: { value: 'Disc 2 of 4' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save note' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('The database is locked');
        expect(screen.getByLabelText('Note on this disc')).toHaveValue('Disc 2 of 4');
    });
});
