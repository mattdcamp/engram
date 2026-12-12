import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Whether Engram can be reached through the gateway. Engram has no sign-in of
 * its own: the gateway in front of it does that, and when its session runs out
 * an open page keeps drawing from the cache while every request quietly fails
 * (a fetch follows the redirect to the identity provider and dies on CORS; the
 * WebSocket upgrade is refused). Only a full page load signs in again.
 */
export type Reach = 'ok' | 'signed-out' | 'unreachable';

/** How long the live connection may be down before it is worth asking why. */
export const DOWN_GRACE_MS = 10_000;
/** How often to ask again while something is wrong. */
export const RECHECK_MS = 15_000;

/**
 * What a `/health` answer says. `undefined` means the request threw. A
 * redirect (seen as opaque, since it is not followed) or a refusal means the
 * gateway wants a sign-in; anything else that isn't a 200 means the server is
 * down or the network is.
 */
export function interpretHealth(response: Pick<Response, 'type' | 'status'> | undefined): Reach {
    if (!response) return 'unreachable';
    if (response.type === 'opaqueredirect' || response.status === 401 || response.status === 403) return 'signed-out';
    return response.status === 200 ? 'ok' : 'unreachable';
}

/** Ask `/health`, without following the gateway's redirect to the sign-in. */
export async function checkHealth(): Promise<Reach> {
    try {
        const response = await fetch('/health', { redirect: 'manual', cache: 'no-store', credentials: 'same-origin' });
        return interpretHealth(response);
    } catch {
        return interpretHealth(undefined);
    }
}

/** Don't reload for a lost sign-in again this soon after the last time. */
export const RELOAD_GAP_MS = 60_000;
const RELOADED_AT = 'engram.signin-reload-at';

/**
 * Whether to reload the page now to sign in again, and if so, note that it was
 * done. A full page load is what sends the browser through the gateway's
 * sign-in and back. Once per `RELOAD_GAP_MS` per tab: if the page comes back
 * and is still signed out, something else is wrong, and reloading in a loop
 * would only hide it. Without session storage there is no way to tell, so no.
 */
export function claimSignInReload(now = Date.now()): boolean {
    try {
        const last = Number(sessionStorage.getItem(RELOADED_AT));
        if (last && now - last < RELOAD_GAP_MS) return false;
        sessionStorage.setItem(RELOADED_AT, String(now));
        return true;
    } catch {
        return false;
    }
}

const failureListeners = new Set<() => void>();

/** Called by the API client when a request fails in a way a lost sign-in or server would explain. */
export function reportRequestFailure(): void {
    for (const listener of failureListeners) listener();
}

/** Whether a failed API request is worth a `/health` check: a network error (the CORS-blocked redirect) or a 401. */
export function suggestsLostReach(error: unknown, status: number | undefined): boolean {
    return error instanceof TypeError || status === 401;
}

/**
 * Watches for a lost sign-in or server. Nothing is asked while all is well; a
 * check runs when the live connection has been down for a while or an API
 * request fails like that. While something is wrong it asks again every
 * `RECHECK_MS` and on return to the tab, and clears once `/health` answers and
 * the live connection is back.
 */
export function useReach(connected: boolean): Reach {
    const [reach, setReach] = useState<Reach>('ok');
    const connectedNow = useRef(connected);
    const reachNow = useRef(reach);
    const checking = useRef(false);
    useEffect(() => {
        connectedNow.current = connected;
        reachNow.current = reach;
    }, [connected, reach]);

    const check = useCallback(async () => {
        // Many requests fail together when the server goes; one question is enough.
        if (checking.current) return;
        checking.current = true;
        try {
            const result = await checkHealth();
            // A 200 alone doesn't clear a notice while the live connection is still down:
            // the page isn't working again until both are.
            if (result !== 'ok') setReach(result);
            else if (connectedNow.current) setReach('ok');
        } finally {
            checking.current = false;
        }
    }, []);

    useEffect(() => {
        if (connected) {
            if (reachNow.current !== 'ok') void check();
            return;
        }
        // Short drops (a server restart, a phone waking) heal on their own.
        const timer = setTimeout(() => void check(), DOWN_GRACE_MS);
        return () => clearTimeout(timer);
    }, [connected, check]);

    useEffect(() => {
        const listener = () => void check();
        failureListeners.add(listener);
        return () => void failureListeners.delete(listener);
    }, [check]);

    useEffect(() => {
        if (reach === 'ok') return;
        const timer = setInterval(() => void check(), RECHECK_MS);
        const onVisible = () => {
            if (document.visibilityState === 'visible') void check();
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', onVisible);
        };
    }, [reach, check]);

    return reach;
}
