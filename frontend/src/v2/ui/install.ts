import { useSyncExternalStore } from 'react';
import type { Command } from '../commands/types';

/**
 * Installing v2 as an app (Add to Home Screen, or Install in Chrome and Edge).
 * The manifest (`/manifest.webmanifest`) makes it installable; this decides what
 * the interface offers:
 *
 * - `installed`: running as the installed app (`display-mode: standalone`), so nothing.
 * - `prompt`: the browser fired `beforeinstallprompt` (Chrome, Edge, Android), so an
 *   Install button that opens the browser's own dialog.
 * - `ios`: iPhone and iPad have no install prompt, only Share, Add to Home Screen; say so.
 * - `none`: the browser can't install it, or already has; nothing.
 */
export type InstallOffer = 'installed' | 'prompt' | 'ios' | 'none';

/** Chrome's event; not in the DOM types. */
interface BeforeInstallPromptEvent extends Event {
    prompt(): Promise<void>;
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
let installed = false;
const listening = new WeakSet<Window>();
const listeners = new Set<() => void>();
const notify = () => {
    for (const listener of listeners) listener();
};

/**
 * Keep the browser's install prompt for later. Called before the app renders:
 * the event fires early, once, and is lost if nobody is listening.
 */
export function listenForInstall(win: Window = window): void {
    if (listening.has(win)) return;
    listening.add(win);
    win.addEventListener('beforeinstallprompt', (event) => {
        // Keep it for the Install command instead of the browser's own banner.
        event.preventDefault();
        deferred = event as BeforeInstallPromptEvent;
        notify();
    });
    win.addEventListener('appinstalled', () => {
        deferred = null;
        installed = true;
        notify();
    });
}

function standaloneQuery(win: Window): MediaQueryList | null {
    return typeof win.matchMedia === 'function' ? win.matchMedia('(display-mode: standalone)') : null;
}

/** Running as the installed app: the display mode, or iOS's own flag for a home-screen app. */
export function isStandalone(win: Window = window): boolean {
    return Boolean(standaloneQuery(win)?.matches) || (win.navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** iPhone, iPod or iPad (iPadOS says it is a Mac, but a Mac has no touch screen). */
export function isIos(nav: Navigator = navigator): boolean {
    return /iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);
}

export function installOffer(win: Window = window): InstallOffer {
    if (installed || isStandalone(win)) return 'installed';
    if (deferred) return 'prompt';
    if (isIos(win.navigator)) return 'ios';
    return 'none';
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    const query = standaloneQuery(window);
    query?.addEventListener('change', listener);
    return () => {
        listeners.delete(listener);
        query?.removeEventListener('change', listener);
    };
}

export function useInstallOffer(): InstallOffer {
    return useSyncExternalStore(subscribe, () => installOffer(), () => 'none');
}

/** Open the browser's install dialog. The prompt can be shown once; the browser may offer a new one later. */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    const event = deferred;
    if (!event) return 'unavailable';
    deferred = null;
    notify();
    await event.prompt();
    return (await event.userChoice).outcome;
}

/**
 * The palette's "Install as an app": the browser's dialog where there is one,
 * the iOS steps (Settings, `#install`) on an iPhone or iPad, absent otherwise.
 */
export function installCommand(offer: InstallOffer, showIosSteps: () => void): Command {
    return {
        id: 'app.install',
        name: 'Install as an app',
        section: 'Engram',
        keywords: 'pwa home screen desktop add',
        enabled: offer === 'prompt' || offer === 'ios',
        perform: () => (offer === 'ios' ? showIosSteps() : void promptInstall()),
    };
}

/** For tests: forget any kept prompt and installed state. */
export function resetInstallForTests(): void {
    deferred = null;
    installed = false;
    notify();
}
