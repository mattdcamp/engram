import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayLink } from '../api/player';
import { PlayerLinks } from './PlayerLinks';

const JOB = 4;
const TITLE = 17;
const BASE = `https://rips.example.org/api/jobs/${JOB}/titles/${TITLE}`;

const signed = (n: number): PlayLink => ({
    available: true,
    stream_url: `${BASE}/media?token=tok${n}`,
    playlist_url: `${BASE}/playlist.m3u?token=tok${n}`,
    expires_at: '2026-12-14T06:00:00Z',
    detail: null,
});
const plain: PlayLink = {
    available: true,
    stream_url: `${BASE}/media`,
    playlist_url: `${BASE}/playlist.m3u`,
    expires_at: null,
    detail: null,
};
const off: PlayLink = {
    available: false,
    stream_url: null,
    playlist_url: null,
    expires_at: null,
    detail: 'Media player links are off. An admin can turn them on in Settings, Sign-in.',
};

let calls = 0;
function stubServer(answer: (n: number) => PlayLink | Response) {
    calls = 0;
    vi.stubGlobal('fetch', async (request: Request) => {
        expect(new URL(request.url).pathname).toBe(`/api/jobs/${JOB}/titles/${TITLE}/play-link`);
        calls += 1;
        const body = answer(calls);
        if (body instanceof Response) return body;
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
}

function renderLinks() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={queryClient}>
            <PlayerLinks jobId={JOB} titleId={TITLE} />
        </QueryClientProvider>,
    );
}

describe('PlayerLinks', () => {
    let clicked: string[];
    beforeEach(() => {
        clicked = [];
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
            clicked.push(this.getAttribute('href') ?? '');
        });
    });
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('Open in player downloads the playlist with a fresh link, from this site', async () => {
        stubServer(signed);
        renderLinks();
        const open = await screen.findByTestId('player-open');
        expect(screen.getByText(/A link works for 12 hours\./)).toBeInTheDocument();
        fireEvent.click(open);
        await waitFor(() => expect(clicked).toHaveLength(1));
        // Asked again on click: the link handed to the player is the newest one.
        expect(calls).toBe(2);
        expect(clicked[0]).toBe(`/api/jobs/${JOB}/titles/${TITLE}/playlist.m3u?token=tok2`);
    });

    it('Copy stream URL copies a fresh signed URL', async () => {
        stubServer(signed);
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
        renderLinks();
        fireEvent.click(await screen.findByTestId('player-copy'));
        expect(await screen.findByText('Copied')).toBeInTheDocument();
        expect(writeText).toHaveBeenCalledWith(`${BASE}/media?token=tok2`);
        expect(screen.queryByTestId('player-url')).toBeNull();
    });

    describe('with ClipboardItem (Safari, Chromium)', () => {
        class FakeItem {
            constructor(public data: Record<string, Promise<Blob>>) {}
        }
        function stubClipboard() {
            const written: string[] = [];
            const write = vi.fn(async (items: FakeItem[]) => {
                const blob = await items[0].data['text/plain'];
                written.push(await blob.text());
            });
            const writeText = vi.fn().mockResolvedValue(undefined);
            vi.stubGlobal('ClipboardItem', FakeItem);
            vi.stubGlobal('navigator', { ...navigator, clipboard: { write, writeText } });
            return { write, writeText, written };
        }

        it('writes inside the click, with the text arriving after the fetch', async () => {
            stubServer(signed);
            const clip = stubClipboard();
            renderLinks();
            const button = await screen.findByTestId('player-copy');
            fireEvent.click(button);
            // Started in the click itself, before the fresh link has come back.
            expect(clip.write).toHaveBeenCalledTimes(1);
            expect(await screen.findByText('Copied')).toBeInTheDocument();
            expect(clip.written).toEqual([`${BASE}/media?token=tok2`]);
            expect(clip.writeText).not.toHaveBeenCalled();
        });

        it('shows the error, not "Copied", when the link request fails', async () => {
            stubServer((n) =>
                n === 1
                    ? signed(1)
                    : new Response(JSON.stringify({ detail: 'The file for this track is no longer on disk' }), {
                          status: 404,
                          headers: { 'Content-Type': 'application/json' },
                      }),
            );
            const clip = stubClipboard();
            renderLinks();
            fireEvent.click(await screen.findByTestId('player-copy'));
            expect(await screen.findByRole('alert')).toHaveTextContent('The file for this track is no longer on disk');
            expect(screen.queryByText('Copied')).toBeNull();
            expect(clip.written).toEqual([]);
            expect(clip.writeText).not.toHaveBeenCalled();
        });

        it('falls back to copy by hand when the write is refused', async () => {
            stubServer(signed);
            const clip = stubClipboard();
            clip.write.mockRejectedValue(new Error('denied'));
            clip.writeText.mockRejectedValue(new Error('denied'));
            renderLinks();
            fireEvent.click(await screen.findByTestId('player-copy'));
            expect(await screen.findByTestId('player-url')).toHaveValue(`${BASE}/media?token=tok2`);
            expect(screen.queryByText('Copied')).toBeNull();
        });
    });

    it('shows the URL to copy by hand when the clipboard is refused', async () => {
        stubServer(signed);
        const writeText = vi.fn().mockRejectedValue(new Error('denied'));
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
        renderLinks();
        fireEvent.click(await screen.findByTestId('player-copy'));
        const field = await screen.findByTestId('player-url');
        expect(field).toHaveValue(`${BASE}/media?token=tok2`);
        expect(field).toHaveAttribute('readonly');
        expect(screen.getByLabelText(/Couldn't copy/)).toBe(field);
        expect(screen.queryByText('Copied')).toBeNull();
    });

    it('with sign-in off the links are plain and nothing is said about 12 hours', async () => {
        stubServer(() => plain);
        renderLinks();
        await screen.findByTestId('player-open');
        expect(screen.queryByText(/12 hours/)).toBeNull();
    });

    it('says where to turn links on instead of showing buttons when they are off', async () => {
        stubServer(() => off);
        renderLinks();
        expect(await screen.findByTestId('player-links-off')).toHaveTextContent(
            'Media player links are off. An admin can turn them on in Settings, Sign-in.',
        );
        expect(screen.queryByTestId('player-open')).toBeNull();
        expect(screen.queryByTestId('player-copy')).toBeNull();
    });

    it('switches to the off line when links were turned off since the page opened', async () => {
        stubServer((n) => (n === 1 ? signed(1) : off));
        renderLinks();
        fireEvent.click(await screen.findByTestId('player-open'));
        expect(await screen.findByTestId('player-links-off')).toBeInTheDocument();
        expect(clicked).toHaveLength(0);
    });

    it("shows the server's reason when a fresh link fails", async () => {
        stubServer((n) =>
            n === 1
                ? signed(1)
                : new Response(JSON.stringify({ detail: 'The file for this track is no longer on disk' }), {
                      status: 404,
                      headers: { 'Content-Type': 'application/json' },
                  }),
        );
        renderLinks();
        fireEvent.click(await screen.findByTestId('player-copy'));
        expect(await screen.findByRole('alert')).toHaveTextContent('The file for this track is no longer on disk');
    });
});
