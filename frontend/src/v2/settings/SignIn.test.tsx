import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthSettings } from '../api/auth';
import { SignInSection } from './SignIn';

const base: AuthSettings = {
    enabled: false,
    complete: true,
    issuer: 'https://auth.example.org/application/o/engram/',
    client_id: 'engram',
    client_secret: '***',
    allowed_groups: 'Engram Admins',
    groups_claim: 'groups',
    scopes: 'openid profile email',
    session_hours: 168,
    public_url: 'https://rips.example.org',
    trusted_networks: '',
    redirect_uri: 'https://rips.example.org/api/auth/callback',
    locked: [],
    env_names: {
        enabled: 'ENGRAM_AUTH_ENABLED',
        issuer: 'ENGRAM_AUTH_ISSUER',
        client_id: 'ENGRAM_AUTH_CLIENT_ID',
        client_secret: 'ENGRAM_AUTH_CLIENT_SECRET',
        allowed_groups: 'ENGRAM_AUTH_ALLOWED_GROUPS',
        groups_claim: 'ENGRAM_AUTH_GROUPS_CLAIM',
        scopes: 'ENGRAM_AUTH_SCOPES',
        session_hours: 'ENGRAM_AUTH_SESSION_HOURS',
        public_url: 'ENGRAM_AUTH_PUBLIC_URL',
        trusted_networks: 'ENGRAM_AUTH_TRUSTED_NETWORKS',
    },
};

const requests: { method: string; path: string; body: unknown }[] = [];
const assign = vi.fn();

function stubServer(settings: AuthSettings, { testOk = true } = {}) {
    let served = { ...settings };
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        const body = request.method === 'GET' ? null : await request.json().catch(() => null);
        requests.push({ method: request.method, path, body });
        const json = (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
        if (path === '/api/auth/settings' && request.method === 'PUT') {
            const changes = { ...(body as Record<string, unknown>) };
            if (changes.client_secret) changes.client_secret = '***';
            served = { ...served, ...changes } as AuthSettings;
            return json(served);
        }
        if (path === '/api/auth/settings') return json(served);
        if (path === '/api/auth/test') {
            return json(
                testOk
                    ? { ok: true, discovery_url: 'x', issuer: served.issuer, credentials: 'accepted', end_session: true, problems: [], notes: [] }
                    : { ok: false, discovery_url: 'x', issuer: null, credentials: 'rejected', end_session: false, problems: ['The provider refused the client ID or secret.'], notes: [] },
            );
        }
        if (path === '/api/auth/enable') return json({ redirect: 'https://auth.example.org/application/o/authorize/?x=1' });
        if (path === '/api/auth/disable') {
            served = { ...served, enabled: false };
            return json(served);
        }
        return json({});
    });
}

function renderSection(search = '') {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={queryClient}>
            <SignInSection search={search} />
        </QueryClientProvider>,
    );
}

beforeEach(() => {
    requests.length = 0;
    assign.mockClear();
    vi.stubGlobal('location', { ...window.location, assign });
});
afterEach(() => vi.unstubAllGlobals());

describe('Settings: Sign-in', () => {
    it('shows the saved settings, the secret only as set, and the redirect URI', async () => {
        stubServer(base);
        renderSection();
        expect(await screen.findByRole('textbox', { name: 'Issuer' })).toHaveValue(base.issuer);
        expect(screen.getByRole('textbox', { name: 'Allowed groups' })).toHaveValue('Engram Admins');
        expect(screen.getByLabelText('Client secret')).toHaveValue('');
        expect(screen.getByText('Set')).toBeInTheDocument();
        expect(screen.getByLabelText('Redirect URI')).toHaveTextContent('https://rips.example.org/api/auth/callback');
        expect(screen.getByText('Off')).toBeInTheDocument();
    });

    it('saves only what changed, with Save', async () => {
        stubServer(base);
        renderSection();
        const groups = await screen.findByRole('textbox', { name: 'Allowed groups' });
        fireEvent.change(groups, { target: { value: 'Engram Admins, family' } });
        fireEvent.change(screen.getByRole('spinbutton', { name: 'Session length' }), { target: { value: '24' } });
        // Unsaved changes: the test and turning on use what is saved, so they wait.
        expect(screen.getByRole('button', { name: 'Turn on' })).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        await screen.findByText('Saved');
        expect(requests.filter((r) => r.method === 'PUT')).toEqual([
            { method: 'PUT', path: '/api/auth/settings', body: { allowed_groups: 'Engram Admins, family', session_hours: 24 } },
        ]);
        expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled();
    });

    it('a field set on the server is read-only and says by what', async () => {
        stubServer({ ...base, locked: ['issuer', 'client_secret'] });
        renderSection();
        expect(await screen.findByRole('textbox', { name: 'Issuer' })).toBeDisabled();
        expect(screen.getByText('Set by ENGRAM_AUTH_ISSUER.')).toBeInTheDocument();
        expect(screen.getByLabelText('Client secret')).toBeDisabled();
        expect(screen.getByRole('textbox', { name: 'Client ID' })).toBeEnabled();
    });

    it('while on, the provider settings are frozen and Turn off asks first', async () => {
        stubServer({ ...base, enabled: true });
        renderSection();
        expect(await screen.findByRole('textbox', { name: 'Issuer' })).toBeDisabled();
        expect(screen.getAllByText('Turn sign-in off to change this.').length).toBeGreaterThan(0);
        expect(screen.getByRole('textbox', { name: 'Allowed groups' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
        expect(await screen.findByRole('dialog')).toHaveTextContent('Everyone is signed out');
        fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
        await waitFor(() => expect(requests.some((r) => r.path === '/api/auth/disable')).toBe(true));
        expect(await screen.findByText('Off')).toBeInTheDocument();
    });

    it('Test says whether the provider accepted the client', async () => {
        stubServer(base);
        renderSection();
        fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
        expect(await screen.findByText(/Provider found\. Client accepted\./)).toBeInTheDocument();
    });

    it('Test shows the problem when it fails', async () => {
        stubServer(base, { testOk: false });
        renderSection();
        fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
        expect(await screen.findByText(/refused the client ID or secret/)).toBeInTheDocument();
    });

    it('Turn on sends the browser to the provider; it is not on yet', async () => {
        stubServer(base);
        renderSection();
        fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }));
        await waitFor(() => expect(assign).toHaveBeenCalledWith('https://auth.example.org/application/o/authorize/?x=1'));
        expect(requests.filter((r) => r.method === 'POST').map((r) => r.path)).toEqual(['/api/auth/enable']);
    });

    it('Turn on waits for an issuer and client ID', async () => {
        stubServer({ ...base, complete: false, issuer: '', client_id: '' });
        renderSection();
        expect(await screen.findByRole('button', { name: 'Turn on' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Test' })).toBeDisabled();
    });

    it('says how the sign-in that turns it on went', async () => {
        stubServer({ ...base, enabled: true });
        renderSection('?sign_in=enabled');
        expect(await screen.findByText('Sign-in is on. You signed in, so it works.')).toBeInTheDocument();
    });

    it('says when that sign-in was refused', async () => {
        stubServer(base);
        renderSection('?sign_in=denied');
        expect(await screen.findByText(/isn’t in an allowed group, so sign-in is still off/)).toBeInTheDocument();
    });
});
