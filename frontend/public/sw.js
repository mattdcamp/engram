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
 *
 * Quick approve (the push_quick_approve setting): a review alert for a disc
 * one tap can add also carries `approve`, the job id. Where the browser shows
 * notification buttons (desktop Chrome, Edge, Firefox; not Safari or iOS), the
 * alert gets an "Add to library" button that asks the server to add it
 * (POST /api/jobs/{id}/quick-approve, with this site's own cookies; no token
 * travels in the alert) and then says how it went. If the server refuses, or
 * the user is signed out, the alert's page opens instead: the quick-approve
 * screen, which says why (or the sign-in, which comes back to it).
 */

const ICON = '/brand/web/icon-192.png';
const APPROVE_ACTION = 'approve';

self.addEventListener('install', () => {
    // A new version takes over at once; with no cache there is nothing to migrate.
    self.skipWaiting();
});

function sitePath(url) {
    if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return '/';
    return url;
}

/** A job id to approve from the alert, or null. */
function approveJob(value) {
    return Number.isInteger(value) && value > 0 ? value : null;
}

/** Whether this browser shows buttons on a notification. Safari (and iOS) does not. */
function actionsSupported() {
    return typeof Notification !== 'undefined' && Number(Notification.maxActions) > 0;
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
    const approve = approveJob(data.approve);
    const options = {
        body: typeof data.body === 'string' ? data.body : '',
        tag,
        // A later alert for the same disc replaces the earlier one, and still buzzes.
        renotify: Boolean(tag),
        icon: ICON,
        data: { url: sitePath(data.url) },
    };
    if (approve && actionsSupported()) {
        options.actions = [{ action: APPROVE_ACTION, title: 'Add to library' }];
        options.data.approve = approve;
    }
    event.waitUntil(self.registration.showNotification(title, options));
});

/** Focus an open Engram window on `path`, or open one. */
async function openPage(path) {
    const target = new URL(sitePath(path), self.location.origin).href;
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
}

/** "Add to library" pressed on the alert: the server decides and adds; else open the quick screen. */
async function approveFromAlert(notification) {
    const data = notification.data || {};
    const jobId = approveJob(data.approve);
    if (!jobId) {
        await openPage(data.url);
        return;
    }
    let response = null;
    try {
        response = await fetch(`/api/jobs/${jobId}/quick-approve`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        });
    } catch {
        response = null;
    }
    if (!response || !response.ok) {
        // Refused, signed out or offline: the quick screen says which.
        await openPage(data.url);
        return;
    }
    const result = await response.json().catch(() => ({}));
    const name = typeof result.name === 'string' && result.name ? result.name : 'The disc';
    await self.registration.showNotification(`${name} added to the library`, {
        body: typeof result.message === 'string' ? result.message : '',
        tag: notification.tag || undefined,
        icon: ICON,
        data: { url: `/history/${jobId}` },
    });
}

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    if (event.action === APPROVE_ACTION) {
        event.waitUntil(approveFromAlert(event.notification));
        return;
    }
    event.waitUntil(openPage(event.notification.data && event.notification.data.url));
});
