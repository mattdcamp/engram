import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configKey, type Config } from '../api/settings';
import { endpointTag } from '../ui/push';
import { Alerts } from './Alerts';

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/this-browser';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1';

interface Device {
    id: number;
    label: string;
    service: string;
    endpoint_tag: string;
    created_at: string;
    last_success_at: string | null;
    consecutive_failures: number;
}

const requests: { method: string; path: string; body: unknown }[] = [];
let devices: Device[] = [];
let enabled = false;

function device(id: number, label: string, tag: string): Device {
    return { id, label, service: 'Google', endpoint_tag: tag, created_at: '2026-12-12T20:00:00Z', last_success_at: null, consecutive_failures: 0 };
}

function stubServer() {
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        const body = request.method === 'GET' || request.method === 'DELETE' ? null : await request.json().catch(() => null);
        requests.push({ method: request.method, path, body });
        const json = (data: unknown, code = 200) =>
            new Response(JSON.stringify(data), { status: code, headers: { 'Content-Type': 'application/json' } });
        if (path === '/api/push/start') {
            enabled = true;
            return json({ enabled, public_key: 'BAEC', device_count: devices.length });
        }
        if (path === '/api/push/devices' && request.method === 'POST') {
            const saved = device(9, 'Windows · Chrome', await endpointTag((body as { endpoint: string }).endpoint));
            devices = [...devices, saved];
            return json(saved, 201);
        }
        if (path === '/api/push/devices') return json(devices);
        const test = path.match(/^\/api\/push\/devices\/(\d+)\/test$/);
        if (test) return json({ sent: true, removed: false, message: 'Sent. It should arrive in a few seconds.' });
        const one = path.match(/^\/api\/push\/devices\/(\d+)$/);
        if (one && request.method === 'DELETE') {
            devices = devices.filter((d) => d.id !== Number(one[1]));
            return new Response(null, { status: 204 });
        }
        if (path === '/api/config') return json({ push_enabled: enabled, push_notify_review: true, push_notify_completed: true, push_notify_failed: true });
        return json({});
    });
}

/** A browser with the Push API; `subscribed` says whether this browser already has a subscription. */
function stubBrowser({ ua = CHROME, subscribed = false, permission = 'granted' as NotificationPermission } = {}) {
    let current: unknown = subscribed ? { endpoint: ENDPOINT, unsubscribe: vi.fn(async () => true) } : null;
    const subscription = {
        endpoint: ENDPOINT,
        toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'P', auth: 'A' } }),
        unsubscribe: vi.fn(async () => {
            current = null;
            return true;
        }),
    };
    const registration = {
        pushManager: {
            getSubscription: vi.fn(async () => current),
            subscribe: vi.fn(async () => {
                current = subscription;
                return subscription;
            }),
        },
        unregister: vi.fn(async () => true),
    };
    const serviceWorker = {
        register: vi.fn(async () => registration),
        getRegistration: vi.fn(async () => (current || serviceWorker.register.mock.calls.length ? registration : undefined)),
        ready: Promise.resolve(registration),
    };
    Object.defineProperty(window.navigator, 'serviceWorker', { value: serviceWorker, configurable: true });
    Object.defineProperty(window.navigator, 'userAgent', { value: ua, configurable: true });
    vi.stubGlobal('PushManager', class {});
    vi.stubGlobal('Notification', { permission: permission === 'denied' ? 'denied' : 'default', requestPermission: vi.fn(async () => permission) });
    return { serviceWorker, registration };
}

function renderAlerts(overrides: Partial<Config> = {}) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    queryClient.setQueryData(configKey(), {
        push_enabled: enabled,
        push_notify_review: true,
        push_notify_completed: true,
        push_notify_failed: true,
        ...overrides,
    } as Config);
    render(
        <QueryClientProvider client={queryClient}>
            <Alerts />
        </QueryClientProvider>,
    );
}

beforeEach(() => {
    devices = [];
    enabled = false;
    requests.length = 0;
});

afterEach(() => {
    vi.unstubAllGlobals();
    // jsdom's own navigator values come back from its prototype.
    delete (window.navigator as unknown as Record<string, unknown>).serviceWorker;
    delete (window.navigator as unknown as Record<string, unknown>).userAgent;
});

describe('Alerts', () => {
    it('says so when the browser has no Push API, and registers nothing', async () => {
        stubServer();
        renderAlerts();
        expect(await screen.findByText(/This browser can’t show alerts/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Turn on alerts on this device' })).not.toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'Send alerts' })).not.toBeInTheDocument();
    });

    it('asks an iPhone to add the app to the Home Screen first', async () => {
        stubServer();
        stubBrowser({ ua: IPHONE });
        renderAlerts();
        expect(await screen.findByText(/Add to Home Screen/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Turn on alerts on this device' })).not.toBeInTheDocument();
    });

    it('explains how to undo a block', async () => {
        stubServer();
        stubBrowser({ permission: 'denied' });
        renderAlerts();
        expect(await screen.findByText('Notifications are blocked for Engram on this device.')).toBeInTheDocument();
        expect(screen.getByText(/set Notifications to Allow/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Turn on alerts on this device' })).not.toBeInTheDocument();
    });

    it('notices an undone block on Check again, without a reload', async () => {
        stubServer();
        stubBrowser({ permission: 'denied' });
        renderAlerts();
        await screen.findByText('Notifications are blocked for Engram on this device.');
        vi.stubGlobal('Notification', { permission: 'default', requestPermission: vi.fn(async () => 'granted') });
        fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
        expect(await screen.findByRole('button', { name: 'Turn on alerts on this device' })).toBeInTheDocument();
    });

    it('turns alerts on for this device: permission, server key, service worker, subscription', async () => {
        stubServer();
        const browser = stubBrowser();
        renderAlerts();
        // Nothing is registered just by opening Settings.
        expect(browser.serviceWorker.register).not.toHaveBeenCalled();

        fireEvent.click(await screen.findByRole('button', { name: 'Turn on alerts on this device' }));
        expect(await screen.findByText('This device gets alerts.')).toBeInTheDocument();
        expect(browser.serviceWorker.register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
        const posts = requests.filter((r) => r.method === 'POST').map((r) => r.path);
        expect(posts).toEqual(['/api/push/start', '/api/push/devices']);
        expect(requests.find((r) => r.path === '/api/push/devices' && r.method === 'POST')?.body).toEqual({
            endpoint: ENDPOINT,
            keys: { p256dh: 'P', auth: 'A' },
        });
        const row = await screen.findByText('Windows · Chrome');
        expect(within(row).getByText('This device')).toBeInTheDocument();
        expect(await screen.findByRole('switch', { name: 'Alerts' })).toBeChecked();
    });

    it('lists devices with Send a test and Remove; removing this one drops the service worker', async () => {
        devices = [device(1, 'iPhone · Safari', 'aaaaaaaaaaaaaaaa'), device(2, 'Windows · Chrome', await endpointTag(ENDPOINT))];
        enabled = true;
        stubServer();
        const browser = stubBrowser({ subscribed: true });
        renderAlerts();

        const phone = (await screen.findByText('iPhone · Safari')).closest('li')!;
        fireEvent.click(within(phone).getByRole('button', { name: 'Send a test' }));
        expect(await within(phone).findByText('Sent. It should arrive in a few seconds.')).toBeInTheDocument();
        expect(requests.some((r) => r.method === 'POST' && r.path === '/api/push/devices/1/test')).toBe(true);

        const mine = (await screen.findByText('This device')).closest('li')!;
        fireEvent.click(within(mine).getByRole('button', { name: 'Remove' }));
        await waitFor(() => expect(browser.registration.unregister).toHaveBeenCalled());
        expect(requests.some((r) => r.method === 'DELETE' && r.path === '/api/push/devices/2')).toBe(true);
        expect(await screen.findByRole('button', { name: 'Turn on alerts on this device' })).toBeInTheDocument();
    });

    it('removing another device leaves this browser alone', async () => {
        devices = [device(1, 'iPhone · Safari', 'aaaaaaaaaaaaaaaa')];
        enabled = true;
        stubServer();
        const browser = stubBrowser();
        renderAlerts();
        const phone = (await screen.findByText('iPhone · Safari')).closest('li')!;
        fireEvent.click(within(phone).getByRole('button', { name: 'Remove' }));
        await waitFor(() => expect(screen.queryByText('iPhone · Safari')).not.toBeInTheDocument());
        expect(browser.registration.unregister).not.toHaveBeenCalled();
    });

    it('says when alerts are off for every device', async () => {
        devices = [device(1, 'iPhone · Safari', 'aaaaaaaaaaaaaaaa')];
        stubServer();
        stubBrowser();
        renderAlerts({ push_enabled: false });
        expect(await screen.findByText('Alerts are off: nothing is sent to any device.')).toBeInTheDocument();
        expect(screen.getByRole('switch', { name: 'Alerts' })).not.toBeChecked();
        expect(screen.queryByRole('switch', { name: 'A disc needs you' })).not.toBeInTheDocument();
    });

    it('has quick approve under "A disc needs you", off by default, and saves it', async () => {
        devices = [device(1, 'iPhone · Safari', 'aaaaaaaaaaaaaaaa')];
        enabled = true;
        stubServer();
        stubBrowser();
        renderAlerts({ push_enabled: true, push_quick_approve: false });
        const quick = await screen.findByRole('switch', { name: 'Quick approve from the alert' });
        expect(quick).not.toBeChecked();
        expect(screen.getByText(/never replaced/)).toBeInTheDocument();
        fireEvent.click(quick);
        await waitFor(() => expect(requests.some((r) => r.method === 'PUT' && r.path === '/api/config')).toBe(true));
        const put = requests.find((r) => r.method === 'PUT' && r.path === '/api/config')!;
        expect(put.body).toMatchObject({ push_quick_approve: true });
    });

    it('hides quick approve while "A disc needs you" is off', async () => {
        devices = [device(1, 'iPhone · Safari', 'aaaaaaaaaaaaaaaa')];
        enabled = true;
        stubServer();
        stubBrowser();
        renderAlerts({ push_enabled: true, push_notify_review: false });
        expect(await screen.findByRole('switch', { name: 'A disc needs you' })).not.toBeChecked();
        expect(screen.queryByRole('switch', { name: 'Quick approve from the alert' })).not.toBeInTheDocument();
    });
});
