/*
 * Engram's service worker: alerts on a phone, nothing else.
 *
 * It is registered only when alerts are turned on for a device
 * (src/v2/ui/push.ts) and unregistered when that device stops getting them.
 * There is deliberately no `fetch` handler and no cache: pages, the API and
 * the WebSocket go to the network exactly as they do without it.
 *
 * The server sends a JSON payload: { title, body, tag, url }. `url` is a path
 * on this site; anything else opens the home page.
 */

self.addEventListener('install', () => {
    // A new version takes over at once; with no cache there is nothing to migrate.
    self.skipWaiting();
});

function sitePath(url) {
    if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return '/';
    return url;
}

self.addEventListener('push', (event) => {
    let data = {};
    try {
        data = event.data ? event.data.json() : {};
    } catch {
        data = { body: event.data ? event.data.text() : '' };
    }
    const title = typeof data.title === 'string' && data.title ? data.title : 'Engram';
    const tag = typeof data.tag === 'string' && data.tag ? data.tag : undefined;
    event.waitUntil(
        self.registration.showNotification(title, {
            body: typeof data.body === 'string' ? data.body : '',
            tag,
            // A later alert for the same disc replaces the earlier one, and still buzzes.
            renotify: Boolean(tag),
            icon: '/brand/web/icon-192.png',
            data: { url: sitePath(data.url) },
        }),
    );
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const target = new URL(sitePath(event.notification.data && event.notification.data.url), self.location.origin).href;
    event.waitUntil(
        (async () => {
            const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
            const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
            if (!open) {
                await self.clients.openWindow(target);
                return;
            }
            await open.focus();
            try {
                // Works for a page this worker controls (one loaded after alerts were turned on).
                await open.navigate(target);
            } catch {
                // An older page: it navigates itself (listenForAlertClicks in src/v2/ui/push.ts).
                open.postMessage({ type: 'engram:navigate', url: target });
            }
        })(),
    );
});
