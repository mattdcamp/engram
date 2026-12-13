import { signInHref } from './api/auth';

const WORDS: Record<string, { heading: string; line: string }> = {
    denied: { heading: 'Not allowed', line: 'Your account isn’t in a group that may use Engram.' },
    failed: { heading: 'Sign-in failed', line: 'The sign-in didn’t finish. Try again.' },
    expired: { heading: 'Sign-in failed', line: 'The sign-in took too long or began in another browser. Try again.' },
};
const SIGNED_OUT = { heading: 'Signed out', line: 'You’re signed out of Engram.' };

/**
 * The page at `/signed-out`: where signing out lands, and where a failed
 * sign-in explains itself (`?reason=denied|failed|expired`). Drawn on its own,
 * without the app's data or live connection, so it never asks the server for
 * anything and never bounces straight back into the sign-in.
 */
export function SignedOut({ search = globalThis.location?.search ?? '' }: { search?: string }) {
    const reason = new URLSearchParams(search).get('reason') ?? '';
    const words = WORDS[reason] ?? SIGNED_OUT;
    return (
        <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-3 px-4">
            <p className="font-semibold">Engram</p>
            <h1 className="text-xl font-semibold">{words.heading}</h1>
            <p className="text-sm text-muted">{words.line}</p>
            <a
                href={signInHref('/')}
                className="self-start rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-on-accent hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none"
            >
                Sign in
            </a>
        </main>
    );
}
