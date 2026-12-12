import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiIdentitySuggestion } from './AiIdentitySuggestion';
import { parseAiIdentity } from './aiIdentity';

const READY = JSON.stringify({
    status: 'ready',
    content_type: 'movie',
    tmdb_id: 12444,
    name: 'Harry Potter and the Deathly Hallows: Part 1',
    year: '2010',
    season: null,
    confidence: 0.96,
    reason: 'Track names say Part 1 and the 146 min feature matches.',
});

afterEach(() => vi.unstubAllGlobals());

describe('AiIdentitySuggestion', () => {
    it('renders nothing without a suggestion', () => {
        const { container } = render(<AiIdentitySuggestion jobId={64} raw={null} />);
        expect(container).toBeEmptyDOMElement();
    });

    it.each(['none', 'failed'])('renders nothing for status %s', (status) => {
        const { container } = render(<AiIdentitySuggestion jobId={64} raw={JSON.stringify({ status })} />);
        expect(container).toBeEmptyDOMElement();
    });

    it('says the AI is being asked while it runs', () => {
        render(<AiIdentitySuggestion jobId={64} raw={JSON.stringify({ status: 'pending' })} />);
        expect(screen.getByTestId('ai-identity-pending')).toHaveTextContent('Asking the AI');
    });

    it('shows the pick, confidence and reason', () => {
        render(<AiIdentitySuggestion jobId={64} raw={READY} />);
        const box = screen.getByTestId('ai-identity-suggestion');
        expect(box).toHaveTextContent('Harry Potter and the Deathly Hallows: Part 1 (2010) · movie · 96% sure');
        expect(box).toHaveTextContent('Track names say Part 1');
    });

    it('applies the pick through re-identify', async () => {
        const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
        vi.stubGlobal('fetch', fetchMock);
        const onApplied = vi.fn();
        render(<AiIdentitySuggestion jobId={64} raw={READY} onApplied={onApplied} />);

        fireEvent.click(screen.getByRole('button', { name: 'Use suggestion' }));

        await waitFor(() => expect(onApplied).toHaveBeenCalled());
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('/api/jobs/64/re-identify');
        expect(JSON.parse(init.body as string)).toEqual({
            title: 'Harry Potter and the Deathly Hallows: Part 1',
            content_type: 'movie',
            tmdb_id: 12444,
        });
    });

    it('sends the season for a show', async () => {
        const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
        vi.stubGlobal('fetch', fetchMock);
        const raw = JSON.stringify({ status: 'ready', content_type: 'tv', tmdb_id: 1972, name: 'Battlestar Galactica', year: '2004', season: 4, confidence: 0.9, reason: 'S45 = season 4.5' });
        render(<AiIdentitySuggestion jobId={56} raw={raw} />);
        expect(screen.getByTestId('ai-identity-suggestion')).toHaveTextContent('season 4 · TV show');

        fireEvent.click(screen.getByRole('button', { name: 'Use suggestion' }));

        await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(JSON.parse(init.body as string).season).toBe(4);
    });

    it('shows why applying failed', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ detail: 'Job moved on' }) })));
        render(<AiIdentitySuggestion jobId={64} raw={READY} />);
        fireEvent.click(screen.getByRole('button', { name: 'Use suggestion' }));
        expect(await screen.findByTestId('ai-identity-error')).toHaveTextContent('Job moved on');
    });

    it('says when the AI identified the disc itself', () => {
        render(<AiIdentitySuggestion jobId={64} raw={READY.replace('"ready"', '"applied"')} />);
        expect(screen.getByTestId('ai-identity-applied')).toHaveTextContent('Identified by the AI as Harry Potter');
    });

    it('ignores malformed JSON', () => {
        expect(parseAiIdentity('{oops')).toBeNull();
        expect(parseAiIdentity('{"no":"status"}')).toBeNull();
    });
});
