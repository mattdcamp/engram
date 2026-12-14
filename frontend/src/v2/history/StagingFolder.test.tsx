import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StagingFolder } from './StagingFolder';

const PATH = '/staging/job_9_FIREFLY_D1';
const requests: { method: string; path: string }[] = [];

function show(recovery: Record<string, unknown>, open: { status: number; body: unknown } = { status: 200, body: { status: 'opened', job_id: 9 } }) {
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        requests.push({ method: request.method, path: url.pathname });
        const json = (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
        if (url.pathname === '/api/jobs/9/recovery') return json({ job_id: 9, ...recovery });
        if (url.pathname === '/api/jobs/9/open-staging') return json(open.body, open.status);
        return json({});
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={queryClient}>
            <StagingFolder jobId={9} />
        </QueryClientProvider>,
    );
}

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

describe('staging folder of a failed disc', () => {
    it('shows the path and copies it; no "Open folder" when the server says it cannot open it', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
        show({ staging_path: PATH, staging_exists: true, file_count: 3, can_retry: true, reason: null, can_open: false });

        expect(await screen.findByTestId('staging-path')).toHaveTextContent(PATH);
        expect(screen.getByText('Holds 3 ripped files.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Open folder' })).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
        expect(await screen.findByText('Copied.')).toBeInTheDocument();
        expect(writeText).toHaveBeenCalledWith(PATH);
    });

    it('says how to copy by hand when the browser refuses', async () => {
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
        show({ staging_path: PATH, staging_exists: true, file_count: 1, can_open: false });
        fireEvent.click(await screen.findByRole('button', { name: 'Copy path' }));
        expect(await screen.findByText("Couldn't copy. Select the path and copy it yourself.")).toBeInTheDocument();
    });

    it('offers "Open folder" when the server says it can, and asks the server to open it', async () => {
        show({ staging_path: PATH, staging_exists: true, file_count: 1, can_open: true });
        fireEvent.click(await screen.findByRole('button', { name: 'Open folder' }));
        expect(await screen.findByText('Opened on the machine running Engram.')).toBeInTheDocument();
        expect(requests).toContainEqual({ method: 'POST', path: '/api/jobs/9/open-staging' });
    });

    it('shows the server’s reason when opening fails', async () => {
        show(
            { staging_path: PATH, staging_exists: true, file_count: 1, can_open: true },
            { status: 403, body: { detail: 'This endpoint is only reachable from the host machine' } },
        );
        fireEvent.click(await screen.findByRole('button', { name: 'Open folder' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('This endpoint is only reachable from the host machine');
    });

    it('says when the folder is gone', async () => {
        show({ staging_path: PATH, staging_exists: false, file_count: 0, can_open: false });
        expect(await screen.findByText('This folder no longer exists.')).toBeInTheDocument();
    });

    it('draws nothing without a staging path', async () => {
        show({ staging_path: null, staging_exists: false, file_count: 0 });
        await waitFor(() => expect(requests.some((r) => r.path === '/api/jobs/9/recovery')).toBe(true));
        expect(screen.queryByTestId('staging-folder')).toBeNull();
    });
});
