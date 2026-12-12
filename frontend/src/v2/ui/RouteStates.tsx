import { Link, type ErrorComponentProps } from '@tanstack/react-router';
import { errorText } from '../api/queries';

/** An address that leads nowhere, such as `/v2/review/abc`. */
export function NotFound() {
    return (
        <div className="mx-auto max-w-md py-16 text-center">
            <h1 className="text-lg font-semibold">Nothing here</h1>
            <p className="mt-2 text-sm text-muted">That address doesn&apos;t match a screen or a disc.</p>
            <Link to="/" className="mt-4 inline-block rounded-md bg-accent px-3 py-2 text-sm font-medium text-on-accent">
                Go to discs
            </Link>
        </div>
    );
}

/** A screen that couldn't load anything at all (no local copy and no answer). */
export function RouteProblem({ error, reset }: ErrorComponentProps) {
    return (
        <div role="alert" className="mx-auto max-w-md py-16 text-center">
            <h1 className="text-lg font-semibold">Couldn&apos;t load this</h1>
            <p className="mt-2 text-sm break-words text-muted">{errorText(error)}</p>
            <button
                type="button"
                onClick={reset}
                className="mt-4 rounded-md bg-accent px-3 py-2 text-sm font-medium text-on-accent"
            >
                Try again
            </button>
        </div>
    );
}
