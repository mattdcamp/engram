import { Link, Outlet } from '@tanstack/react-router';
import { useLiveConnection } from './live/liveConnection';

/** The frame around every v2 page. */
export function Shell() {
    const { connected } = useLiveConnection();
    return (
        <div className="min-h-dvh">
            <header className="sticky top-0 z-10 border-b border-line/60 bg-canvas/80 backdrop-blur-lg">
                <div className="mx-auto flex max-w-4xl items-center gap-3 px-4 py-3">
                    <Link to="/" className="flex items-center gap-2 font-semibold tracking-tight">
                        Engram
                        <span className="rounded-full bg-raised px-2 py-0.5 text-[11px] font-medium text-muted">v2</span>
                    </Link>
                    <span
                        role="status"
                        aria-label={connected ? 'Live' : 'Reconnecting'}
                        title={connected ? 'Live' : 'Reconnecting'}
                        className={`size-2 rounded-full ${connected ? 'bg-good' : 'animate-pulse bg-warn'}`}
                    />
                    <a href="/" className="ml-auto text-sm text-muted hover:text-ink">
                        Current interface
                    </a>
                </div>
            </header>
            <main className="mx-auto max-w-4xl px-4 py-6">
                <Outlet />
            </main>
        </div>
    );
}
