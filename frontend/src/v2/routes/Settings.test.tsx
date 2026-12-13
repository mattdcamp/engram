import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { preferencesKey } from '../api/preferences';
import { configBody, configKey, type Config } from '../api/settings';
import { createAppRouter } from '../router';

const config: Config = {
    ai_api_key: '***', ai_auto_accept: false, ai_episode_matching_enabled: true, ai_identification_enabled: false,
    ai_identity_suggestions: false, ai_local_base_url: '', ai_match_evidence: false, ai_model: '', ai_provider: 'gemini',
    allow_lan_access: false, always_review: false, movie_dialogue_check: false, analyst_movie_dominance_threshold: 0.6,
    analyst_movie_min_duration: 4800, analyst_tv_duration_variance: 120, analyst_tv_max_duration: 4200,
    analyst_tv_min_cluster_size: 3, analyst_tv_min_duration: 1080, auto_eject_enabled: true, backup_before_rip: false,
    backup_path: '', conflict_resolution_default: 'ask', contribution_pseudonym: 'abc', dashboard_base_url: '',
    disc_episode_entry: false, discdb_api_key_set: false, discdb_api_url: 'https://thediscdb.com',
    discdb_contribution_tier: 2, discdb_contributions_enabled: false, discdb_enabled: true, discdb_export_path: '',
    discord_mention_review: '', discord_notify_completed: true, discord_notify_failed: true, discord_notify_review: true,
    discord_notify_ripped: false, discord_template_completed: '', discord_template_failed: '', discord_template_review: '',
    discord_template_ripped: '', discord_webhook_url: '', enable_background_pretranscription: true,
    enable_fingerprint_contributions: true, enable_gpu_acceleration: false, episode_ordering_preference: 'aired',
    extras_policy: 'keep', ffmpeg_path: '', fingerprint_disclosure_accepted: true, fingerprint_disclosure_accepted_at: null,
    fingerprint_server_url: 'https://fp.example.org', fpcalc_path: '', hold_before_rip: true,
    import_destination_mode: 'library', import_watch_path: 'D:/Imports', library_movies_path: 'M:/Movies',
    library_tv_path: 'M:/TV', makemkv_key: '', makemkv_min_title_length: 120, makemkv_path: 'C:/MakeMKV/makemkvcon64.exe',
    max_concurrent_matches: 2, naming_episode_format: '{show} - S{season:02d}E{episode:02d}',
    naming_movie_file_format: '', naming_movie_format: '{title} ({year})', naming_season_format: 'Season {season:02d}',
    naming_tv_show_format: '{show}', opensubtitles_api_key: '', opensubtitles_password: '', opensubtitles_username: '',
    pretranscribe_full_file: false, ripping_file_poll_interval: 5, ripping_file_ready_timeout: 600,
    ripping_stability_checks: 3, sentinel_poll_interval: 2, setup_complete: true, skip_alternate_versions: false, rip_only_missing: false,
    skip_duplicate_titles: false, staging_cleanup_days: 7, staging_cleanup_policy: 'on_success', staging_path: 'S:/Staging',
    staging_watch_enabled: false, stop_track_enabled: false, timeout_backing_up_seconds: 7200,
    timeout_identifying_seconds: 600, timeout_matching_seconds: 1800, timeout_organizing_seconds: 600,
    timeout_ripping_seconds: 1200, tmdb_api_key: '***', tmdb_configured: true, tvdb_api_key: '', tvdb_configured: true,
    warn_movie_runtime_mismatch: false, watchdog_enabled: true, watchdog_poll_seconds: 60,
};

const requests: { method: string; path: string; body: unknown }[] = [];
const puts = (path: string) => requests.filter((r) => r.method === 'PUT' && r.path === path).map((r) => r.body);

const SECRETS = new Set(['tmdb_api_key', 'ai_api_key', 'tvdb_api_key', 'makemkv_key', 'discord_webhook_url', 'jellyfin_api_key']);

/** A server whose config PUT answers `status` with `detail`, and keeps what it accepts. */
function stubServer({ status = 200, detail = '', initial = config } = {}) {
    let served: Config = { ...initial };
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        const body = request.method === 'GET' ? null : await request.json().catch(() => null);
        requests.push({ method: request.method, path, body });
        const json = (data: unknown, code = 200) =>
            new Response(JSON.stringify(data), { status: code, headers: { 'Content-Type': 'application/json' } });
        if (path === '/api/config' && request.method === 'PUT') {
            if (status === 200) {
                const changes = Object.entries(body as Record<string, unknown>).map(([k, v]) => [k, SECRETS.has(k) ? '***' : v]);
                served = { ...served, ...Object.fromEntries(changes) };
            }
            return status === 200
                ? json({ status: 'updated', persisted: true, restart_required: [], restart_required_labels: [] })
                : json({ detail }, status);
        }
        if (path === '/api/config') return json(served);
        if (path === '/api/preferences') return json(request.method === 'PUT' ? body : {});
        if (path === '/api/validate/jellyfin') return json({ valid: true, version: 'Media, Jellyfin 10.11.5' });
        return json({});
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
    requests.length = 0;
});

async function renderSettings(preferences: Record<string, unknown> = {}, overrides: Partial<Config> = {}) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    queryClient.setQueryData(configKey(), { ...config, ...overrides });
    queryClient.setQueryData(preferencesKey(), preferences);
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/settings'] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { name: 'Settings', level: 1 });
    return queryClient;
}

const openSection = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

describe('v2 Settings', () => {
    it('shows the saved values', async () => {
        stubServer();
        await renderSettings();
        expect(screen.getByRole('switch', { name: 'Hold before rip' })).toBeChecked();
        expect(screen.getByRole('switch', { name: 'Skip duplicate titles (Blu-ray)' })).not.toBeChecked();
        expect(screen.getByRole('spinbutton', { name: 'Minimum title length' })).toHaveValue(120);

        openSection('Folders');
        expect(await screen.findByRole('textbox', { name: 'Staging folder' })).toHaveValue('S:/Staging');
        openSection('Review');
        expect(await screen.findByRole('combobox', { name: 'Extras' })).toHaveValue('keep');
        expect(screen.getByRole('region', { name: 'Only in the old interface' })).toHaveTextContent(
            'Export and import settings',
        );
    });

    it('a switch saves just that setting, plus the two fields the server would otherwise clear', async () => {
        stubServer();
        await renderSettings();
        fireEvent.click(screen.getByRole('switch', { name: 'Skip duplicate titles (Blu-ray)' }));

        await waitFor(() => expect(screen.getByRole('switch', { name: 'Skip duplicate titles (Blu-ray)' })).toBeChecked());
        await screen.findByText('Saved');
        expect(puts('/api/config')).toEqual([
            {
                import_watch_path: 'D:/Imports',
                fingerprint_server_url: 'https://fp.example.org',
                skip_duplicate_titles: true,
            },
        ]);
    });

    it('a text field saves on Enter and also sends both fields back, even when they are empty', async () => {
        stubServer({ initial: { ...config, import_watch_path: null, fingerprint_server_url: null } });
        await renderSettings({}, { import_watch_path: null, fingerprint_server_url: null });
        openSection('Folders');
        const tv = await screen.findByRole('textbox', { name: 'TV library' });
        fireEvent.focus(tv);
        fireEvent.change(tv, { target: { value: 'N:/Shows' } });
        fireEvent.keyDown(tv, { key: 'Enter' });
        fireEvent.blur(tv);

        await screen.findByText('Saved');
        expect(puts('/api/config')).toEqual([
            { import_watch_path: null, fingerprint_server_url: null, library_tv_path: 'N:/Shows' },
        ]);
    });

    it('configBody keeps both quirk fields unless the change is to them', () => {
        expect(configBody(config, { extras_policy: 'skip' })).toEqual({
            import_watch_path: 'D:/Imports', fingerprint_server_url: 'https://fp.example.org', extras_policy: 'skip',
        });
        expect(configBody({ ...config, import_watch_path: undefined }, { fingerprint_server_url: null })).toEqual({
            import_watch_path: null, fingerprint_server_url: null,
        });
    });

    it('never shows a stored secret; a new one is sent once and then only "set" is kept', async () => {
        stubServer({ initial: { ...config, tvdb_api_key: '***' } });
        const queryClient = await renderSettings({}, { tvdb_api_key: '***' });
        openSection('Metadata');
        const tmdb = (await screen.findByText('TMDB Read Access Token')).closest('[data-setting]') as HTMLElement;
        expect(tmdb).toHaveTextContent('Token saved');
        const input = within(tmdb).getByPlaceholderText('eyJ…');
        expect(input).toHaveAttribute('type', 'password');
        expect(input).toHaveValue('');
        for (const field of document.querySelectorAll('input')) expect(field.value).not.toBe('***');
        expect(document.body).not.toHaveTextContent('***');
        // Only TheTVDB can be removed; the server can't forget the others.
        expect(screen.getAllByRole('button', { name: 'Remove' })).toHaveLength(1);

        fireEvent.change(input, { target: { value: 'eyJnew-token' } });
        fireEvent.click(within(tmdb).getByRole('button', { name: 'Save' }));
        await within(tmdb).findByText('Saved');
        expect(puts('/api/config')).toEqual([
            {
                import_watch_path: 'D:/Imports',
                fingerprint_server_url: 'https://fp.example.org',
                tmdb_api_key: 'eyJnew-token',
            },
        ]);
        expect(input).toHaveValue('');
        expect(queryClient.getQueryData<Config>(configKey())?.tmdb_api_key).toBe('***');
    });

    it('a refused save puts the old value back and says why', async () => {
        stubServer({ status: 422, detail: 'library_tv_path: not writable' });
        await renderSettings();
        const toggle = screen.getByRole('switch', { name: 'Hold before rip' });
        fireEvent.click(toggle);

        expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: library_tv_path: not writable');
        expect(screen.getByRole('switch', { name: 'Hold before rip' })).toBeChecked();

        openSection('Folders');
        const tv = await screen.findByRole('textbox', { name: 'TV library' });
        fireEvent.change(tv, { target: { value: '/nope' } });
        fireEvent.blur(tv);
        await waitFor(() => expect(tv).toHaveValue('M:/TV'));
        expect(await screen.findByRole('alert')).toHaveTextContent('not writable');
    });

    it('opens the section used last and remembers a new one on the server', async () => {
        stubServer();
        await renderSettings({ 'settings.last_section': 'notifications' });
        expect(screen.getByRole('tab', { name: 'Notifications' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('switch', { name: 'Fails' })).toBeChecked();

        openSection('AI');
        expect(await screen.findByRole('combobox', { name: 'AI provider' })).toHaveValue('gemini');
        await waitFor(() => expect(puts('/api/preferences')).toEqual([{ 'settings.last_section': 'ai' }]));
    });

    it('the theme follows the device until one is chosen, and the choice is saved on the server', async () => {
        stubServer();
        await renderSettings();
        expect(document.documentElement).not.toHaveAttribute('data-theme');
        openSection('Appearance');
        expect(await screen.findByRole('radio', { name: /Match the device/ })).toBeChecked();

        fireEvent.click(screen.getByRole('radio', { name: /^Dark/ }));
        await waitFor(() => expect(document.documentElement).toHaveAttribute('data-theme', 'dark'));
        await waitFor(() => expect(puts('/api/preferences')).toContainEqual({ 'appearance.theme': 'dark' }));
        expect(screen.getByRole('radio', { name: /^Dark/ })).toBeChecked();

        fireEvent.click(screen.getByRole('radio', { name: /Match the device/ }));
        await waitFor(() => expect(document.documentElement).not.toHaveAttribute('data-theme'));
    });

    it('opens in the stored theme', async () => {
        stubServer();
        await renderSettings({ 'appearance.theme': 'light' });
        await waitFor(() => expect(document.documentElement).toHaveAttribute('data-theme', 'light'));
    });

    it('changing the AI provider clears the model and address in the same save', async () => {
        stubServer({ initial: { ...config, ai_model: 'gemini-2.5-pro' } });
        await renderSettings({ 'settings.last_section': 'ai' }, { ai_model: 'gemini-2.5-pro' });
        fireEvent.change(screen.getByRole('combobox', { name: 'AI provider' }), { target: { value: 'ollama' } });
        await screen.findByRole('textbox', { name: 'Server address' });
        await waitFor(() => expect(puts('/api/config')).toHaveLength(1));
        expect(puts('/api/config')[0]).toEqual({
            import_watch_path: 'D:/Imports',
            fingerprint_server_url: 'https://fp.example.org',
            ai_provider: 'ollama',
            ai_model: '',
            ai_local_base_url: '',
        });
    });

    describe('Jellyfin', () => {
        const JELLYFIN = { jellyfin_url: 'http://jellyfin:8096', jellyfin_api_key: '***', jellyfin_configured: true };
        const box = async (label: string) =>
            (await screen.findByText(label, { selector: 'label' })).closest('[data-setting]') as HTMLElement;

        it('without an address and key there is no scan switch, only what it needs', async () => {
            stubServer();
            await renderSettings({ 'settings.last_section': 'jellyfin' });
            expect(await screen.findByRole('textbox', { name: 'Server address' })).toHaveValue('');
            expect(await box('API key')).toHaveTextContent('Not set');
            expect(screen.queryByRole('switch')).not.toBeInTheDocument();
            expect(screen.getByText('Scanning after an add needs a server address and an API key.')).toBeInTheDocument();
        });

        it('shows the saved values and never the key; the scan switch saves on its own', async () => {
            stubServer({ initial: { ...config, ...JELLYFIN } });
            await renderSettings({ 'settings.last_section': 'jellyfin' }, JELLYFIN);
            expect(await screen.findByRole('textbox', { name: 'Server address' })).toHaveValue('http://jellyfin:8096');
            expect(await box('API key')).toHaveTextContent('Key saved');
            expect(document.body).not.toHaveTextContent('***');
            const scan = screen.getByRole('switch', { name: 'Scan Jellyfin after adding to the library' });
            expect(scan).not.toBeChecked();
            fireEvent.click(scan);
            await waitFor(() => expect(puts('/api/config')).toHaveLength(1));
            expect(puts('/api/config')[0]).toEqual({
                import_watch_path: 'D:/Imports',
                fingerprint_server_url: 'https://fp.example.org',
                jellyfin_scan_after_add: true,
            });
        });

        it('a new key is sent once and only "set" is kept', async () => {
            stubServer({ initial: { ...config, ...JELLYFIN } });
            const queryClient = await renderSettings({ 'settings.last_section': 'jellyfin' }, JELLYFIN);
            const key = await box('API key');
            const input = within(key).getByPlaceholderText('Enter a new value to replace it');
            expect(input).toHaveAttribute('type', 'password');
            fireEvent.change(input, { target: { value: 'new-jellyfin-key' } });
            fireEvent.click(within(key).getByRole('button', { name: 'Save' }));
            await within(key).findByText('Saved');
            expect(puts('/api/config')[0]).toMatchObject({ jellyfin_api_key: 'new-jellyfin-key' });
            expect(queryClient.getQueryData<Config>(configKey())?.jellyfin_api_key).toBe('***');
            expect(input).toHaveValue('');
        });

        it('Test checks the saved address, with the typed key if there is one', async () => {
            stubServer({ initial: { ...config, ...JELLYFIN } });
            await renderSettings({ 'settings.last_section': 'jellyfin' }, JELLYFIN);
            const key = await box('API key');
            fireEvent.click(within(key).getByRole('button', { name: 'Test' }));
            expect(await within(key).findByText('Connected (Media, Jellyfin 10.11.5)')).toBeInTheDocument();
            const posts = requests.filter((r) => r.path === '/api/validate/jellyfin');
            expect(posts.map((r) => r.body)).toEqual([{ url: null, api_key: null }]);

            fireEvent.change(within(key).getByPlaceholderText('Enter a new value to replace it'), {
                target: { value: 'typed-key' },
            });
            fireEvent.click(within(key).getByRole('button', { name: 'Test' }));
            await waitFor(() => expect(requests.filter((r) => r.path === '/api/validate/jellyfin')).toHaveLength(2));
            expect(requests.filter((r) => r.path === '/api/validate/jellyfin')[1].body).toEqual({
                url: null,
                api_key: 'typed-key',
            });
        });
    });
});
