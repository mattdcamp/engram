import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '../api/queries';
import { parseDialogueCheck } from './dialogue';
import { DialogueCheck } from './DialogueCheck';

const job = (check: unknown) => ({ id: 7, dialogue_check_json: check == null ? null : JSON.stringify(check) }) as Job;

function show(check: unknown, onSwitched = vi.fn()) {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <DialogueCheck job={job(check)} onSwitched={onSwitched} />
        </QueryClientProvider>,
    );
    return onSwitched;
}

afterEach(() => vi.unstubAllGlobals());

describe('DialogueCheck', () => {
    it('shows nothing when there was no check, or it was unsure', () => {
        show(null);
        show({ verdict: 'unsure', sentence: 'Too little dialogue.' });
        expect(document.querySelector('[data-dialogue]')).toBeNull();
        expect(parseDialogueCheck('{broken')).toBeNull();
    });

    it('says so quietly when the dialogue fits', () => {
        show({ verdict: 'agrees', sentence: 'The dialogue names Deckard and Rachael, as in Blade Runner (1982).' });
        expect(document.querySelector('[data-dialogue="agrees"]')).toHaveTextContent('names Deckard and Rachael');
    });

    it('offers the movie the dialogue points at, and switches to it', async () => {
        const requests: { path: string; body: unknown }[] = [];
        vi.stubGlobal('fetch', async (request: Request) => {
            requests.push({ path: new URL(request.url).pathname, body: await request.json() });
            return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        });
        const onSwitched = show({
            verdict: 'disagrees',
            sentence: 'The dialogue names Newt and Tina: this looks like Fantastic Beasts and Where to Find Them (2016).',
            suggested: { tmdb_id: 259316, name: 'Fantastic Beasts and Where to Find Them', year: 2016 },
            excerpt: 'Mr Scamander, do you know anything about the wizarding community in America?',
        });
        expect(screen.getByText(/Mr Scamander/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Switch to Fantastic Beasts and Where to Find Them (2016)' }));
        await waitFor(() => expect(onSwitched).toHaveBeenCalled());
        expect(requests).toEqual([
            {
                path: '/api/jobs/7/re-identify',
                body: { title: 'Fantastic Beasts and Where to Find Them', content_type: 'movie', tmdb_id: 259316, season: null },
            },
        ]);
    });
});
