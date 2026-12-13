import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMe } from '../api/auth';
import { CommandPalette } from '../commands/CommandPalette';
import { UserMenu } from './UserMenu';

const posts: { path: string; body: unknown }[] = [];
const assign = vi.fn();

function stubServer(me: AuthMe | 401) {
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        const json = (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
        if (path === '/api/auth/me') return me === 401 ? json({ detail: 'Sign-in required' }, 401) : json(me);
        if (path === '/api/auth/logout') {
            const body = await request.json().catch(() => null);
            posts.push({ path, body });
            return json({
                redirect: (body as { everywhere?: boolean })?.everywhere
                    ? 'https://auth.example.org/application/o/engram/end-session/?id_token_hint=x'
                    : '/signed-out',
            });
        }
        return new Response('{}', { status: 200 });
    });
}

function renderMenu() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={queryClient}>
            <CommandPalette>
                <UserMenu />
            </CommandPalette>
        </QueryClientProvider>,
    );
}

const alice: AuthMe = {
    enabled: true,
    access: 'session',
    provider_logout: true,
    user: {
        subject: 'a',
        name: 'Alice Example',
        email: 'alice@example.org',
        groups: ['family'],
        expires_at: '2026-12-19T00:00:00+00:00',
    },
};

beforeEach(() => {
    posts.length = 0;
    assign.mockClear();
    vi.stubGlobal('location', { ...window.location, assign });
});
afterEach(() => vi.unstubAllGlobals());

describe('the user menu', () => {
    it('shows nothing while Engram’s own sign-in is off', async () => {
        stubServer({ enabled: false, access: 'open', user: null, provider_logout: false });
        const { container } = renderMenu();
        await waitFor(() => expect(container.querySelector('[data-command]')).toBeNull());
        expect(screen.queryByRole('group', { name: 'Signed in' })).not.toBeInTheDocument();
    });

    it('shows who is signed in, and Sign out ends the session', async () => {
        stubServer(alice);
        renderMenu();
        const group = await screen.findByRole('group', { name: 'Signed in' });
        expect(group).toHaveTextContent('Alice Example');
        fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
        await waitFor(() => expect(assign).toHaveBeenCalledWith('/signed-out'));
        expect(posts).toEqual([{ path: '/api/auth/logout', body: { everywhere: false } }]);
    });

    it('Sign out everywhere also ends the provider’s session', async () => {
        stubServer(alice);
        renderMenu();
        fireEvent.click(await screen.findByRole('button', { name: 'Sign out everywhere' }));
        await waitFor(() => expect(assign).toHaveBeenCalledWith(expect.stringContaining('/end-session/')));
        expect(posts).toEqual([{ path: '/api/auth/logout', body: { everywhere: true } }]);
    });

    it('offers no provider sign-out where the provider has none', async () => {
        stubServer({ ...alice, provider_logout: false });
        renderMenu();
        await screen.findByRole('group', { name: 'Signed in' });
        expect(screen.queryByRole('button', { name: 'Sign out everywhere' })).not.toBeInTheDocument();
    });

    it('says when this computer is let in without signing in', async () => {
        stubServer({ enabled: true, access: 'loopback', user: null, provider_logout: false });
        renderMenu();
        expect(await screen.findByText('This computer')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument();
    });
});
