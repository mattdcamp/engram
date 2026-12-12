import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approveDisc } from '../api/queries';
import { CommandPalette } from '../commands/CommandPalette';
import { LiveContext } from '../live/liveConnection';
import { DOWN_GRACE_MS, interpretHealth, RECHECK_MS } from '../live/reach';
import { SessionNotice } from './SessionNotice';

/** What `/health` does next: answer like this, or throw (a network error). */
let health: { type?: ResponseType; status: number } | 'throw' = { status: 200 };
const apiRequests: Request[] = [];
let apiFails = false;

function stubFetch() {
    apiRequests.length = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        if (input === '/health') {
            if (health === 'throw') throw new TypeError('Failed to fetch');
            return { type: health.type ?? 'basic', status: health.status, ok: health.status === 200 };
        }
        apiRequests.push(input as Request);
        // A fetch that followed the gateway's redirect to the sign-in fails like this.
        if (apiFails) throw new TypeError('Failed to fetch');
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
}

function renderNotice(connected: boolean) {
    const tree = (live: boolean) => (
        <CommandPalette>
            <LiveContext.Provider value={{ connected: live }}>
                <SessionNotice />
            </LiveContext.Provider>
        </CommandPalette>
    );
    const view = render(tree(connected));
    return { setConnected: (live: boolean) => view.rerender(tree(live)) };
}

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
    vi.useFakeTimers();
    health = { status: 200 };
    apiFails = false;
    stubFetch();
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('interpretHealth', () => {
    it('reads a redirect, a refusal, an error and a 200', () => {
        expect(interpretHealth({ type: 'opaqueredirect', status: 0 })).toBe('signed-out');
        expect(interpretHealth({ type: 'basic', status: 401 })).toBe('signed-out');
        expect(interpretHealth({ type: 'basic', status: 403 })).toBe('signed-out');
        expect(interpretHealth({ type: 'basic', status: 500 })).toBe('unreachable');
        expect(interpretHealth({ type: 'basic', status: 502 })).toBe('unreachable');
        expect(interpretHealth(undefined)).toBe('unreachable');
        expect(interpretHealth({ type: 'basic', status: 200 })).toBe('ok');
    });
});

describe('SessionNotice', () => {
    it('shows nothing while all is well, and asks nothing', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        renderNotice(true);
        await wait(60_000);
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('says signed out when the live connection stays down and /health redirects', async () => {
        health = { type: 'opaqueredirect', status: 0 };
        renderNotice(false);
        await wait(DOWN_GRACE_MS - 1000);
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        await wait(1000);
        const alert = screen.getByRole('alert');
        expect(alert).toHaveTextContent('Signed out');
        expect(alert).toHaveTextContent('Reload to sign in again.');
        expect(screen.getByRole('button', { name: 'Reload' })).toBeEnabled();
    });

    it("says it can't reach Engram when /health throws, and clears once both are back", async () => {
        health = 'throw';
        const { setConnected } = renderNotice(false);
        await wait(DOWN_GRACE_MS);
        expect(screen.getByRole('alert')).toHaveTextContent("Can't reach Engram");
        expect(screen.getByRole('alert')).toHaveTextContent('Retrying.');

        // The server answers again, but the live connection is still down: keep the notice.
        health = { status: 200 };
        await wait(RECHECK_MS);
        expect(screen.getByRole('alert')).toBeInTheDocument();

        setConnected(true);
        await wait(0);
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('checks when an API request fails with a network error', async () => {
        health = { type: 'opaqueredirect', status: 0 };
        apiFails = true;
        renderNotice(true);
        await act(() => approveDisc(1, { kind: 'movie', body: { title_id: 1 } }).catch(() => undefined));
        await wait(0);
        expect(screen.getByRole('alert')).toHaveTextContent('Signed out');
    });

    it('reloads the page from the Reload button, never on its own', async () => {
        const reload = vi.fn();
        vi.stubGlobal('location', { ...window.location, reload });
        health = { status: 401 };
        renderNotice(false);
        await wait(DOWN_GRACE_MS + 5 * RECHECK_MS);
        expect(reload).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
        expect(reload).toHaveBeenCalledOnce();
    });
});

describe('the API client', () => {
    it('sends X-Requested-With, so proxies can answer a lost sign-in with a 401', async () => {
        await approveDisc(1, { kind: 'movie', body: { title_id: 1 } });
        expect(apiRequests[0].headers.get('X-Requested-With')).toBe('XMLHttpRequest');
    });
});
