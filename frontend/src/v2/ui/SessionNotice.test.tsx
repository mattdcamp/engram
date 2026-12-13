import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approveDisc } from '../api/queries';
import { CommandPalette } from '../commands/CommandPalette';
import { LiveContext } from '../live/liveConnection';
import { claimSignInReload, DOWN_GRACE_MS, interpretHealth, RECHECK_MS, RELOAD_GAP_MS } from '../live/reach';
import { SessionNotice } from './SessionNotice';

/** What `/health` does next: answer like this, or throw (a network error). */
let health: { type?: ResponseType; status: number } | 'throw' = { status: 200 };
const apiRequests: Request[] = [];
let apiFails = false;
let me = 200;
/** What `/health` says about Engram's own sign-in (undefined: an older server that doesn't say). */
let signIn: boolean | undefined = true;
let meAsked = 0;

function stubFetch() {
    apiRequests.length = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        if (input === '/health') {
            if (health === 'throw') throw new TypeError('Failed to fetch');
            const said = signIn === undefined ? {} : { sign_in: signIn };
            return {
                type: health.type ?? 'basic',
                status: health.status,
                ok: health.status === 200,
                json: async () => ({ status: 'healthy', ...said }),
            };
        }
        // Engram's own sign-in: 401 when it is on and this browser isn't signed in.
        if (input === '/api/auth/me') {
            meAsked += 1;
            return { type: 'basic', status: me, ok: me === 200 };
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

const reload = vi.fn();

beforeEach(() => {
    vi.useFakeTimers();
    health = { status: 200 };
    apiFails = false;
    me = 200;
    signIn = true;
    meAsked = 0;
    stubFetch();
    reload.mockClear();
    sessionStorage.clear();
    vi.stubGlobal('location', { ...window.location, reload });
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
        expect(alert).toHaveTextContent('Reloading to sign in.');
        expect(reload).toHaveBeenCalledOnce();
    });

    it('does not reload again when it just did: it leaves the Reload button', async () => {
        // The page reloaded for a lost sign-in a moment ago and is still signed out.
        expect(claimSignInReload()).toBe(true);
        health = { type: 'opaqueredirect', status: 0 };
        renderNotice(false);
        await wait(DOWN_GRACE_MS + 2 * RECHECK_MS);
        expect(reload).not.toHaveBeenCalled();
        expect(screen.getByRole('alert')).toHaveTextContent('Reload to sign in again.');
        fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
        expect(reload).toHaveBeenCalledOnce();
    });

    it('reloads for a lost sign-in at most once a minute per tab', () => {
        expect(claimSignInReload(1_000_000)).toBe(true);
        expect(claimSignInReload(1_000_000 + RELOAD_GAP_MS - 1)).toBe(false);
        expect(claimSignInReload(1_000_000 + RELOAD_GAP_MS)).toBe(true);
    });

    it("says it can't reach Engram when /health throws, and clears once both are back", async () => {
        health = 'throw';
        const { setConnected } = renderNotice(false);
        await wait(DOWN_GRACE_MS);
        expect(screen.getByRole('alert')).toHaveTextContent("Can't reach Engram");
        expect(screen.getByRole('alert')).toHaveTextContent('Retrying.');
        // An unreachable server never reloads the page: it would only go blank.
        await wait(5 * RECHECK_MS);
        expect(reload).not.toHaveBeenCalled();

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

    it("with Engram's own sign-in, /health answers but /api/auth/me says signed out: reload once", async () => {
        me = 401;
        renderNotice(false);
        await wait(DOWN_GRACE_MS);
        expect(screen.getByRole('alert')).toHaveTextContent('Signed out');
        expect(reload).toHaveBeenCalledOnce();
    });

    it("doesn't ask /api/auth/me when /health says Engram's own sign-in is off", async () => {
        signIn = false;
        me = 401; // would read as signed out if it were asked
        renderNotice(false);
        await wait(DOWN_GRACE_MS);
        expect(meAsked).toBe(0);
        expect(screen.queryByRole('alert')).toBeNull();
        expect(reload).not.toHaveBeenCalled();
    });

    it('asks /api/auth/me when an older server says nothing about sign-in', async () => {
        signIn = undefined;
        me = 401;
        renderNotice(false);
        await wait(DOWN_GRACE_MS);
        expect(meAsked).toBeGreaterThan(0);
        expect(screen.getByRole('alert')).toHaveTextContent('Signed out');
    });

    it('reloads once on its own for a 401 too, however long it stays signed out', async () => {
        health = { status: 401 };
        renderNotice(false);
        await wait(DOWN_GRACE_MS + 5 * RECHECK_MS);
        expect(reload).toHaveBeenCalledOnce();
    });
});

describe('the API client', () => {
    it('sends X-Requested-With, so proxies can answer a lost sign-in with a 401', async () => {
        await approveDisc(1, { kind: 'movie', body: { title_id: 1 } });
        expect(apiRequests[0].headers.get('X-Requested-With')).toBe('XMLHttpRequest');
    });
});
