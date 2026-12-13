/**
 * The service worker (`public/sw.js`), run against a fake worker scope: what a
 * push shows, and what a tap or the "Add to library" button does.
 */
import { describe, expect, it, vi } from 'vitest';
import SOURCE from '../../../public/sw.js?raw';

const ORIGIN = 'https://engram.example.com';

type Listener = (event: unknown) => void;

interface Shown {
    title: string;
    options: { body?: string; tag?: string; actions?: { action: string; title: string }[]; data?: Record<string, unknown> };
}

/** Load sw.js into a fake scope. `maxActions` 0 is Safari/iOS (no buttons). */
function loadWorker({ maxActions = 2, response }: { maxActions?: number; response?: () => Promise<Response> } = {}) {
    const listeners: Record<string, Listener> = {};
    const shown: Shown[] = [];
    const opened: string[] = [];
    const fetchMock = vi.fn(response ?? (async () => new Response('{}', { status: 200 })));
    const self = {
        location: { origin: ORIGIN },
        addEventListener: (type: string, fn: Listener) => {
            listeners[type] = fn;
        },
        skipWaiting: vi.fn(),
        registration: {
            showNotification: vi.fn(async (title: string, options: Shown['options']) => {
                shown.push({ title, options });
            }),
        },
        clients: {
            matchAll: vi.fn(async () => []),
            openWindow: vi.fn(async (url: string) => {
                opened.push(url);
            }),
        },
    };
    const NotificationStub = maxActions > 0 ? { maxActions } : {};
    new Function('self', 'fetch', 'Notification', SOURCE)(self, fetchMock, NotificationStub);

    const push = async (payload: unknown) => {
        let done: Promise<unknown> = Promise.resolve();
        listeners.push({ data: { json: () => payload, text: () => '' }, waitUntil: (p: Promise<unknown>) => (done = p) });
        await done;
    };
    const click = async (notification: { data?: Record<string, unknown>; tag?: string }, action = '') => {
        let done: Promise<unknown> = Promise.resolve();
        listeners.notificationclick({
            action,
            notification: { ...notification, close: vi.fn() },
            waitUntil: (p: Promise<unknown>) => (done = p),
        });
        await done;
    };
    return { shown, opened, fetchMock, push, click };
}

const reviewAlert = { title: 'The Show S1 disc 1 needs you', body: '2 tracks ready to add. Tap to check.', url: '/review/7/quick', tag: 'engram-job-7', approve: 7 };

describe('sw.js', () => {
    it('shows an alert as before when it carries no approve', async () => {
        const worker = loadWorker();
        await worker.push({ title: 'Disc needs you', body: '2 tracks to check', url: '/review/7', tag: 'engram-job-7' });
        expect(worker.shown).toHaveLength(1);
        expect(worker.shown[0].options.actions).toBeUndefined();
        expect(worker.shown[0].options.data).toEqual({ url: '/review/7' });
    });

    it('adds the Add to library button where the browser shows buttons', async () => {
        const worker = loadWorker({ maxActions: 2 });
        await worker.push(reviewAlert);
        expect(worker.shown[0].options.actions).toEqual([{ action: 'approve', title: 'Add to library' }]);
        expect(worker.shown[0].options.data).toEqual({ url: '/review/7/quick', approve: 7 });
    });

    it('shows no button on Safari and iOS, where a tap opens the quick screen', async () => {
        const worker = loadWorker({ maxActions: 0 });
        await worker.push(reviewAlert);
        expect(worker.shown[0].options.actions).toBeUndefined();
        await worker.click(worker.shown[0].options);
        expect(worker.opened).toEqual([`${ORIGIN}/review/7/quick`]);
        expect(worker.fetchMock).not.toHaveBeenCalled();
    });

    it('ignores an approve that is not a job id', async () => {
        const worker = loadWorker();
        await worker.push({ ...reviewAlert, approve: '7; drop' });
        expect(worker.shown[0].options.actions).toBeUndefined();
    });

    it('a plain tap on an alert with the button opens the quick screen without adding', async () => {
        const worker = loadWorker();
        await worker.push(reviewAlert);
        await worker.click(worker.shown[0].options);
        expect(worker.fetchMock).not.toHaveBeenCalled();
        expect(worker.opened).toEqual([`${ORIGIN}/review/7/quick`]);
    });

    it('the button adds through the server with the site cookies and confirms', async () => {
        const worker = loadWorker({
            response: async () =>
                new Response(JSON.stringify({ job_id: 7, name: 'The Show S1 disc 1', added: 2, skipped: 0, message: 'Added 2 tracks to the library.' }), {
                    status: 200,
                }),
        });
        await worker.push(reviewAlert);
        await worker.click({ ...worker.shown[0].options, tag: 'engram-job-7' }, 'approve');
        expect(worker.fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = worker.fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('/api/jobs/7/quick-approve');
        expect(init.method).toBe('POST');
        expect(init.credentials).toBe('same-origin');
        expect(String(init.body)).toBe('{}');
        expect(worker.opened).toEqual([]);
        const confirm = worker.shown[1];
        expect(confirm.title).toBe('The Show S1 disc 1 added to the library');
        expect(confirm.options.body).toBe('Added 2 tracks to the library.');
        expect(confirm.options.data).toEqual({ url: '/history/7' });
        expect(confirm.options.actions).toBeUndefined();
    });

    it('a refusal opens the quick screen, which says why', async () => {
        const worker = loadWorker({
            response: async () => new Response(JSON.stringify({ detail: 'Two tracks have the same episode.' }), { status: 409 }),
        });
        await worker.push(reviewAlert);
        await worker.click(worker.shown[0].options, 'approve');
        expect(worker.shown).toHaveLength(1);
        expect(worker.opened).toEqual([`${ORIGIN}/review/7/quick`]);
    });

    it('signed out (401) or offline opens the quick screen too', async () => {
        const signedOut = loadWorker({ response: async () => new Response('{"detail":"Sign-in required"}', { status: 401 }) });
        await signedOut.push(reviewAlert);
        await signedOut.click(signedOut.shown[0].options, 'approve');
        expect(signedOut.opened).toEqual([`${ORIGIN}/review/7/quick`]);

        const offline = loadWorker({
            response: async () => {
                throw new TypeError('Failed to fetch');
            },
        });
        await offline.push(reviewAlert);
        await offline.click(offline.shown[0].options, 'approve');
        expect(offline.opened).toEqual([`${ORIGIN}/review/7/quick`]);
    });
});
