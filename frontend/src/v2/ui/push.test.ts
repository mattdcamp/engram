import { afterEach, describe, expect, it, vi } from 'vitest';
import { blockedHelp, endpointTag, keyBytes, pushSupport, subscribeThisDevice, unsubscribeThisDevice } from './push';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';

function fakeWindow({
    ua = CHROME,
    standalone = false,
    push = true,
    permission = 'default',
}: { ua?: string; standalone?: boolean; push?: boolean; permission?: NotificationPermission } = {}) {
    const navigator = { userAgent: ua, maxTouchPoints: 0, ...(push ? { serviceWorker: {} } : {}) } as unknown as Navigator;
    return {
        navigator,
        isSecureContext: true,
        matchMedia: () => ({ matches: standalone }) as MediaQueryList,
        ...(push ? { PushManager: class {}, Notification: { permission } } : {}),
    } as unknown as Window;
}

const MAC_SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15';
const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';

describe('blockedHelp', () => {
    it('sends an iPhone to the Settings app', () => {
        expect(blockedHelp(fakeWindow({ ua: IPHONE, standalone: true }))).toBe(
            'Open the Settings app, then Notifications, then Engram, and turn on Allow Notifications.',
        );
    });
    it('points Chrome at the icon beside the address, and the installed app at App info', () => {
        expect(blockedHelp(fakeWindow())).toMatch(/icon left of the address/);
        expect(blockedHelp(fakeWindow({ standalone: true }))).toMatch(/App info/);
    });
    it('names Safari’s and the Mac’s own settings', () => {
        expect(blockedHelp(fakeWindow({ ua: MAC_SAFARI }))).toMatch(/Safari menu/);
        expect(blockedHelp(fakeWindow({ ua: MAC_SAFARI, standalone: true }))).toMatch(/System Settings/);
    });
    it('knows Firefox', () => {
        expect(blockedHelp(fakeWindow({ ua: FIREFOX }))).toMatch(/Send Notifications/);
    });
});

describe('pushSupport', () => {
    it('is ready in a browser with the Push API', () => {
        expect(pushSupport(fakeWindow())).toBe('ready');
    });
    it('says the browser cannot when it lacks the Push API', () => {
        expect(pushSupport(fakeWindow({ push: false }))).toBe('unsupported');
    });
    it('reports a block', () => {
        expect(pushSupport(fakeWindow({ permission: 'denied' }))).toBe('denied');
    });
    it('asks an iPhone to add the app to the Home Screen first', () => {
        expect(pushSupport(fakeWindow({ ua: IPHONE, push: false }))).toBe('ios-install');
        expect(pushSupport(fakeWindow({ ua: IPHONE }))).toBe('ios-install');
    });
    it('is ready in the iPhone app on the Home Screen', () => {
        expect(pushSupport(fakeWindow({ ua: IPHONE, standalone: true }))).toBe('ready');
    });
});

describe('keys and tags', () => {
    it('decodes a base64url key without padding', () => {
        expect(Array.from(keyBytes('BAEC_-8'))).toEqual([4, 1, 2, 255, 239]);
    });
    it('tags an endpoint like the server: the first 16 hex digits of its SHA-256', async () => {
        // sha256("abc") = ba7816bf8f01cfea414140de5dae2223...
        expect(await endpointTag('abc')).toBe('ba7816bf8f01cfea');
    });
});

describe('subscribing and unsubscribing', () => {
    afterEach(() => vi.unstubAllGlobals());

    function serviceWorkerStub(existing: PushSubscription | null = null) {
        const subscription = {
            toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'P', auth: 'A' } }),
            unsubscribe: vi.fn(async () => true),
        };
        const pushManager = {
            getSubscription: vi.fn(async (): Promise<PushSubscription | null> => existing),
            subscribe: vi.fn(async () => subscription),
        };
        const registration = { pushManager, unregister: vi.fn(async () => true) };
        const serviceWorker = {
            register: vi.fn(async () => registration),
            getRegistration: vi.fn(async () => registration),
            ready: Promise.resolve(registration),
        };
        return { serviceWorker, registration, pushManager, subscription };
    }

    it('registers the service worker only when asked, then subscribes with the server key', async () => {
        const sw = serviceWorkerStub();
        vi.stubGlobal('Notification', { requestPermission: vi.fn(async () => 'granted') });
        const win = { navigator: { serviceWorker: sw.serviceWorker } } as unknown as Window;
        const json = await subscribeThisDevice('BAEC', win);
        expect(sw.serviceWorker.register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
        expect(sw.pushManager.subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true }));
        expect(json).toEqual({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'P', auth: 'A' } });
    });

    it('does not register anything when permission is refused', async () => {
        const sw = serviceWorkerStub();
        vi.stubGlobal('Notification', { requestPermission: vi.fn(async () => 'denied') });
        const win = { navigator: { serviceWorker: sw.serviceWorker } } as unknown as Window;
        await expect(subscribeThisDevice('BAEC', win)).rejects.toThrow('blocked');
        expect(sw.serviceWorker.register).not.toHaveBeenCalled();
    });

    it('drops the subscription and the service worker together', async () => {
        const sw = serviceWorkerStub();
        sw.pushManager.getSubscription.mockResolvedValue(sw.subscription as unknown as PushSubscription);
        await unsubscribeThisDevice({ serviceWorker: sw.serviceWorker } as unknown as Navigator);
        expect(sw.subscription.unsubscribe).toHaveBeenCalled();
        expect(sw.registration.unregister).toHaveBeenCalled();
    });
});
