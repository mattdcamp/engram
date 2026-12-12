import { Link, Outlet } from '@tanstack/react-router';
import { useLiveConnection } from './live/liveConnection';

/** The frame around every v2 page. */
export function Shell() {
    const { connected } = useLiveConnection();
    return (
        <div className="min-h-dvh bg-sv-bg0 text-sv-ink">
            <header className="sticky top-0 z-10 flex items-center gap-3 border-b border-sv-line bg-sv-bg0/90 px-4 py-3 backdrop-blur">
                <Link to="/" className="font-mono text-sm tracking-[0.2em] text-sv-cyan uppercase">
                    Engram <span className="text-sv-magenta">v2</span>
                </Link>
                <span
                    role="status"
                    aria-label={connected ? 'Live' : 'Reconnecting'}
                    title={connected ? 'Live' : 'Reconnecting'}
                    className={`size-2 rounded-full ${connected ? 'bg-sv-green' : 'bg-sv-amber animate-pulse'}`}
                />
                <a href="/" className="ml-auto font-mono text-xs text-sv-ink-dim hover:text-sv-ink">
                    Current interface
                </a>
            </header>
            <main className="mx-auto max-w-3xl px-4 py-4">
                <Outlet />
            </main>
        </div>
    );
}
