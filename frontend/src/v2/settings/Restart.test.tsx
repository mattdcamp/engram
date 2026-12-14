import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitForRestart, type RestartStatus } from '../api/settings';
import { RestartSection } from './Restart';

const ready: RestartStatus = { mode: 'packaged', can_restart: true, hint: '', active_jobs: false };
const requests: { method: string; path: string; header: string | null }[] = [];

function stubServer({
    status = ready,
    statusCode = 200,
    auth = { enabled: false, can_change: true },
    restartCode = 200,
}: {
    status?: RestartStatus | { detail: string };
    statusCode?: number;
    auth?: { enabled: boolean; can_change: boolean };
    restartCode?: number;
} = {}) {
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        requests.push({ method: request.method, path, header: request.headers.get('X-Engram-Request') });
        const json = (data: unknown, code = 200) =>
            new Response(JSON.stringify(data), { status: code, headers: { 'Content-Type': 'application/json' } });
        if (path === '/api/restart/status') return json(status, statusCode);
        if (path === '/api/auth/settings') return json(auth);
        if (path === '/api/restart') {
            return restartCode === 200 ? json({ ok: true }) : json({ detail: 'A disc operation is in progress.' }, restartCode);
        }
        return json({});
    });
}

function renderSection(props: Parameters<typeof RestartSection>[0] = {}) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={queryClient}>
            <RestartSection {...props} />
        </QueryClientProvider>,
    );
}

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

describe('Settings: Restart', () => {
    it('asks first, says what a restart does to a busy disc, then restarts and reloads', async () => {
        stubServer();
        const reload = vi.fn();
        const wait = vi.fn(async () => true);
        renderSection({ wait, reload });
        const button = await screen.findByTestId('restart-engram');
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        expect(screen.getByText(/A disc being identified, ripped or matched when it stops fails/)).toBeInTheDocument();
        expect(requests.some((r) => r.path === '/api/restart')).toBe(false);
        fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
        await waitFor(() => expect(reload).toHaveBeenCalled());
        const post = requests.find((r) => r.path === '/api/restart');
        expect(post).toEqual({ method: 'POST', path: '/api/restart', header: '1' });
    });

    it('in Kubernetes, an admin can restart and the wait allows for the pod to start again', async () => {
        stubServer({
            status: { mode: 'kubernetes', can_restart: true, hint: '', active_jobs: false },
            auth: { enabled: true, can_change: true },
        });
        const reload = vi.fn();
        const wait = vi.fn(async () => true);
        renderSection({ wait, reload });
        const button = await screen.findByTestId('restart-engram');
        await waitFor(() => expect(button).toBeEnabled());
        expect(screen.getByText(/A restart takes a minute or two\./)).toBeInTheDocument();
        fireEvent.click(button);
        expect(screen.getByText(/A disc being identified, ripped or matched when it stops fails/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
        await waitFor(() => expect(reload).toHaveBeenCalled());
        expect(wait).toHaveBeenCalledWith('kubernetes');
        expect(requests.find((r) => r.path === '/api/restart')).toEqual({ method: 'POST', path: '/api/restart', header: '1' });
    });

    it('in Kubernetes, a non-admin still sees the button off', async () => {
        stubServer({
            status: { mode: 'kubernetes', can_restart: true, hint: '', active_jobs: false },
            auth: { enabled: true, can_change: false },
        });
        renderSection();
        expect(await screen.findByText('Only an admin can restart Engram.')).toBeInTheDocument();
        expect(screen.getByTestId('restart-engram')).toBeDisabled();
    });

    it('cancel sends nothing', async () => {
        stubServer();
        renderSection();
        const button = await screen.findByTestId('restart-engram');
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByText('Restart Engram?')).not.toBeInTheDocument();
        expect(requests.some((r) => r.path === '/api/restart')).toBe(false);
    });

    it('is off with the reason when Engram runs in a container', async () => {
        stubServer({ status: { mode: 'docker', can_restart: false, hint: 'docker restart engram', active_jobs: false } });
        renderSection();
        await waitFor(() => expect(screen.getByTestId('restart-blocker')).toHaveTextContent(/only as the desktop app/));
        expect(screen.getByTestId('restart-engram')).toBeDisabled();
    });

    it('is off while a disc is busy', async () => {
        stubServer({ status: { ...ready, active_jobs: true } });
        renderSection();
        await waitFor(() => expect(screen.getByTestId('restart-blocker')).toHaveTextContent(/Restart once it finishes/));
        expect(screen.getByTestId('restart-engram')).toBeDisabled();
    });

    it('is off for someone who is not an admin while sign-in is on', async () => {
        stubServer({ auth: { enabled: true, can_change: false } });
        renderSection();
        expect(await screen.findByText('Only an admin can restart Engram.')).toBeInTheDocument();
        expect(screen.getByTestId('restart-engram')).toBeDisabled();
    });

    it('shows the server’s reason when the status is refused', async () => {
        stubServer({ status: { detail: 'Enable LAN access in Settings.' }, statusCode: 403 });
        renderSection();
        await waitFor(() => expect(screen.getByTestId('restart-blocker')).toHaveTextContent(/Enable LAN access in Settings\./));
        expect(screen.getByTestId('restart-engram')).toBeDisabled();
    });

    it('shows a refused restart in place', async () => {
        stubServer({ restartCode: 409 });
        const reload = vi.fn();
        renderSection({ reload, wait: async () => true });
        const button = await screen.findByTestId('restart-engram');
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
        expect(await screen.findByText(/Not restarted: A disc operation is in progress\./)).toBeInTheDocument();
        expect(reload).not.toHaveBeenCalled();
    });

    it('says so when Engram does not come back', async () => {
        stubServer();
        renderSection({ wait: async () => false, reload: vi.fn() });
        const button = await screen.findByTestId('restart-engram');
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
        expect(await screen.findByText(/Engram didn’t come back/)).toBeInTheDocument();
    });
});

describe('waitForRestart', () => {
    it('is done only once the server went away and answers again', async () => {
        const answers = [true, false, false, true];
        const check = vi.fn(async () => answers.shift() ?? true);
        expect(await waitForRestart(check, { tries: 10, delayMs: 0 })).toBe(true);
        expect(check).toHaveBeenCalledTimes(4);
    });

    it('gives up when the server never comes back', async () => {
        expect(await waitForRestart(async () => false, { tries: 3, delayMs: 0 })).toBe(false);
    });

    it('counts a failed check as down', async () => {
        let calls = 0;
        const check = async () => {
            calls += 1;
            if (calls === 1) throw new Error('down');
            return true;
        };
        expect(await waitForRestart(check, { tries: 3, delayMs: 0 })).toBe(true);
    });
});

describe('serverAnswers', () => {
    it('a gateway 5xx is down; a refusal still comes from a running Engram', async () => {
        const { serverAnswers } = await import('../api/settings');
        for (const [code, up] of [
            [200, true],
            [403, true],
            [502, false],
            [503, false],
        ] as const) {
            vi.stubGlobal('fetch', async () => new Response('{}', { status: code, headers: { 'Content-Type': 'application/json' } }));
            expect(await serverAnswers()).toBe(up);
        }
    });
});
