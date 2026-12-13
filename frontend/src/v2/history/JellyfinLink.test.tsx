import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configKey, type Config } from '../api/settings';
import { JellyfinLink } from './JellyfinLink';

const URL_ = 'https://jellyfin.example.com/web/#/details?id=abc&serverId=srv1';
const asked: string[] = [];

function stub(answer: { configured: boolean; found: boolean; url?: string | null } | 'error') {
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        asked.push(path);
        if (answer === 'error') return new Response(JSON.stringify({ detail: 'boom' }), { status: 500 });
        return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
}

function show(ui: React.ReactNode, configured = true) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    queryClient.setQueryData(configKey(), { jellyfin_configured: configured } as Config);
    render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

afterEach(() => {
    vi.unstubAllGlobals();
    asked.length = 0;
});

describe('Play in Jellyfin', () => {
    it('links to the item in a new tab once Jellyfin has it', async () => {
        stub({ configured: true, found: true, url: URL_ });
        show(<JellyfinLink jobId={7} inLibrary />);
        const link = await screen.findByRole('link', { name: 'Play in Jellyfin' });
        expect(link).toHaveAttribute('href', URL_);
        expect(link).toHaveAttribute('target', '_blank');
        expect(asked).toEqual(['/api/jobs/7/jellyfin']);
    });

    it('says so quietly while Jellyfin has not scanned it in', async () => {
        stub({ configured: true, found: false });
        show(<JellyfinLink jobId={7} inLibrary />);
        expect(await screen.findByText('Not in Jellyfin yet')).toBeInTheDocument();
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });

    it('the quiet form shows nothing while it is not there', async () => {
        stub({ configured: true, found: false });
        show(<JellyfinLink jobId={7} inLibrary quiet />);
        await waitFor(() => expect(asked).toHaveLength(1));
        await new Promise((r) => setTimeout(r, 20));
        expect(screen.queryByText('Not in Jellyfin yet')).not.toBeInTheDocument();
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });

    it('a failed lookup shows nothing, not an error', async () => {
        stub('error');
        show(<JellyfinLink jobId={7} inLibrary />);
        await waitFor(() => expect(asked).toHaveLength(1));
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
        expect(screen.queryByText(/jellyfin/i)).not.toBeInTheDocument();
    });

    it('asks nothing when Jellyfin is not set up or the disc is not in the library', async () => {
        stub({ configured: true, found: true, url: URL_ });
        show(<JellyfinLink jobId={7} inLibrary />, false);
        show(<JellyfinLink jobId={8} inLibrary={false} />);
        await new Promise((r) => setTimeout(r, 20));
        expect(asked).toEqual([]);
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });
});
