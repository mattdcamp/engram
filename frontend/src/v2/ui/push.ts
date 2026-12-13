/**
 * Alerts on this device: the browser's side of Web Push.
 *
 * The service worker (`/sw.js`) is registered only by `subscribeThisDevice`
 * (when the user turns alerts on here) and unregistered by
 * `unsubscribeThisDevice`. Nothing here runs on page load except
 * `listenForAlertClicks`, which only listens.
 */
import { isIos, isStandalone } from './install';

export const SERVICE_WORKER_URL = '/sw.js';

/**
 * What this browser can do about alerts:
 * - `unsupported`: no service workers, Push API or notifications (or not a secure page).
 * - `ios-install`: iPhone or iPad in Safari; iOS allows push only for an app on the Home Screen.
 * - `denied`: the user blocked notifications for this site.
 * - `ready`: it can be asked (or already allowed).
 */
export type PushSupport = 'unsupported' | 'ios-install' | 'denied' | 'ready';

export function pushSupport(win: Window = window): PushSupport {
    const nav = win.navigator;
    const hasApis = 'serviceWorker' in nav && 'PushManager' in win && 'Notification' in win && win.isSecureContext !== false;
    if (isIos(nav) && !isStandalone(win)) return 'ios-install';
    if (!hasApis) return 'unsupported';
    if ((win as Window & { Notification: typeof Notification }).Notification.permission === 'denied') return 'denied';
    return 'ready';
}

/**
 * Where to undo a block on this device. A web page can't open the system's or
 * the browser's settings itself (no link reaches them), so this names the
 * exact place instead.
 */
export function blockedHelp(win: Window = window): string {
    const nav = win.navigator;
    const ua = nav.userAgent;
    const installed = isStandalone(win);
    if (isIos(nav)) return 'Open the Settings app, then Notifications, then Engram, and turn on Allow Notifications.';
    if (/Android/.test(ua))
        return installed
            ? 'Press and hold Engram’s icon, tap App info, then Notifications, and allow them.'
            : 'Tap the icon left of the address, then Permissions, then Notifications, and allow them.';
    if (/Firefox\//.test(ua)) return 'Click the icon left of the address and remove the Blocked mark next to Send Notifications.';
    const safari = /Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\//.test(ua);
    if (safari)
        return installed
            ? 'Open System Settings, then Notifications, then Engram, and turn on Allow notifications.'
            : 'In the Safari menu choose Settings, then Websites, then Notifications, and set this site to Allow.';
    return installed
        ? 'Open the menu in the app’s title bar, choose App info, then Settings, and set Notifications to Allow.'
        : 'Click the icon left of the address, and set Notifications to Allow.';
}

/** The base64url VAPID key as the bytes `pushManager.subscribe` wants. */
export function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
    const base64 = (base64url + '='.repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const bytes = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
}

/** First 16 hex digits of SHA-256(endpoint): how the server's device list names this browser. */
export async function endpointTag(endpoint: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 16);
}

/** This browser's subscription, without registering anything. */
export async function currentSubscription(nav: Navigator = navigator): Promise<PushSubscription | null> {
    if (!('serviceWorker' in nav)) return null;
    const registration = await nav.serviceWorker.getRegistration('/');
    return (await registration?.pushManager.getSubscription()) ?? null;
}

/** The tag of this browser's subscription, or null when it has none. */
export async function currentEndpointTag(nav: Navigator = navigator): Promise<string | null> {
    const subscription = await currentSubscription(nav);
    return subscription ? endpointTag(subscription.endpoint) : null;
}

export interface SubscriptionJson {
    endpoint: string;
    keys: { p256dh: string; auth: string };
}

export class PushRefused extends Error {}

/**
 * Ask for permission, register the service worker and subscribe. Must run from
 * a tap (browsers ask for permission only then). Throws `PushRefused` with
 * words for the user when permission isn't given.
 */
export async function subscribeThisDevice(publicKey: string, win: Window = window): Promise<SubscriptionJson> {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
        throw new PushRefused(
            permission === 'denied' ? 'Notifications are blocked for this site.' : 'Notifications were not allowed.',
        );
    }
    const registration = await win.navigator.serviceWorker.register(SERVICE_WORKER_URL, { scope: '/' });
    await win.navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    const subscription =
        existing ??
        (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }));
    const json = subscription.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new PushRefused('The browser gave no subscription.');
    return { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } };
}

/** Drop this browser's subscription and the service worker with it: alerts were its only use. */
export async function unsubscribeThisDevice(nav: Navigator = navigator): Promise<void> {
    if (!('serviceWorker' in nav)) return;
    const registration = await nav.serviceWorker.getRegistration('/');
    if (!registration) return;
    const subscription = await registration.pushManager.getSubscription();
    await subscription?.unsubscribe();
    await registration.unregister();
}

let listening = false;

/**
 * A page opened before alerts were turned on isn't controlled by the service
 * worker, so a tapped alert asks it to go to the disc. Only listens: registers nothing.
 */
export function listenForAlertClicks(win: Window = window): void {
    if (listening || !('serviceWorker' in win.navigator)) return;
    listening = true;
    const container = win.navigator.serviceWorker;
    container.addEventListener('message', (event: MessageEvent) => {
        const data = event.data as { type?: string; url?: string } | null;
        if (data?.type !== 'engram:navigate' || typeof data.url !== 'string') return;
        const url = new URL(data.url, win.location.origin);
        if (url.origin === win.location.origin) win.location.assign(url.pathname + url.search);
    });
    container.startMessages?.();
}
