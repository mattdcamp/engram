/**
 * Engram's own sign-in (`/api/auth`): who is signed in, signing out, and the
 * Sign-in settings. Requests throw the server's error body (`{detail}`), which
 * `errorText` turns into words.
 */
import './queries';
import {
    getSettingsApiAuthSettingsGetOptions,
    getSettingsApiAuthSettingsGetQueryKey,
    meApiAuthMeGetOptions,
    meApiAuthMeGetQueryKey,
} from './generated/@tanstack/react-query.gen';
import {
    askForSetupCodeApiAuthSetupCodePost,
    disableApiAuthDisablePost,
    enableApiAuthEnablePost,
    logoutApiAuthLogoutPost,
    putSettingsApiAuthSettingsPut,
    testSettingsApiAuthTestPost,
} from './generated/sdk.gen';
import type { AuthSettings, AuthSettingsUpdate, EnableRequest } from './generated/types.gen';

export type { AuthMe, AuthSettings, AuthSettingsUpdate, AuthTestResult, AuthUser } from './generated/types.gen';

/**
 * Whether sign-in is on and who this is. A 401 (signed out) is an error, which
 * the session notice handles; never kept in the local copy.
 */
export const meQuery = () => ({
    ...meApiAuthMeGetOptions(),
    staleTime: 5 * 60_000,
    retry: false,
    meta: { localCopy: false },
});
export const meKey = () => meApiAuthMeGetQueryKey();

/** The Sign-in settings, with the client secret as "***" when one is stored. */
export const authSettingsQuery = () => ({ ...getSettingsApiAuthSettingsGetOptions(), meta: { localCopy: false } });
export const authSettingsKey = () => getSettingsApiAuthSettingsGetQueryKey();

/** Save some Sign-in settings. Never turns sign-in on or off. */
export async function saveAuthSettings(body: AuthSettingsUpdate): Promise<AuthSettings> {
    return (await putSettingsApiAuthSettingsPut({ body, throwOnError: true })).data;
}

/** Check the saved settings against the provider, without a browser. */
export const testAuth = async () => (await testSettingsApiAuthTestPost({ throwOnError: true })).data;

/**
 * Start turning sign-in on: the server tests the settings, then answers with
 * the provider's sign-in page. Sign-in is switched on only when that sign-in
 * comes back, so a mistake can't lock anyone out.
 */
export async function startEnable(body: EnableRequest): Promise<string> {
    return (await enableApiAuthEnablePost({ body, throwOnError: true })).data.redirect;
}

/**
 * Have the server write the setup code to its own log. From any computer but
 * the server itself, saving and turning on while sign-in is off need it: it
 * proves the person setting up sign-in can read the server's log.
 */
export async function askForSetupCode(): Promise<string> {
    return (await askForSetupCodeApiAuthSetupCodePost({ throwOnError: true })).data.detail;
}

export async function disableAuth(): Promise<AuthSettings> {
    return (await disableApiAuthDisablePost({ throwOnError: true })).data;
}

/** End this browser's session; `everywhere` also ends it at the provider. Returns where to go next. */
export async function signOut(everywhere = false): Promise<string> {
    return (await logoutApiAuthLogoutPost({ body: { everywhere }, throwOnError: true })).data.redirect;
}

/** Where the browser goes to sign in and come back to `next`. */
export function signInHref(next = '/'): string {
    return `/api/auth/login?next=${encodeURIComponent(next)}`;
}
