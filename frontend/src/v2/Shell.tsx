import { Link, Outlet, useNavigate } from '@tanstack/react-router';
import { CommandPalette } from './commands/CommandPalette';
import { DiscSearch } from './commands/DiscSearch';
import { useCommands } from './commands/useCommands';
import { RefreshProblem } from './ui/RefreshProblem';
import { useLiveConnection } from './live/liveConnection';

/** The frame around every v2 page, inside the command palette every screen registers with. */
export function Shell() {
    return (
        <CommandPalette>
            <Frame />
        </CommandPalette>
    );
}

function Frame() {
    const { connected } = useLiveConnection();
    const navigate = useNavigate();
    useCommands([
        { id: 'go.home', name: 'Go to discs', section: 'Go to', keywords: 'home dashboard', perform: () => void navigate({ to: '/' }) },
        { id: 'go.review', name: 'Go to the review queue', section: 'Go to', perform: () => void navigate({ to: '/review' }) },
        { id: 'go.import', name: 'Go to import', section: 'Go to', perform: () => void navigate({ to: '/import' }) },
        {
            id: 'go.history',
            name: 'Go to history',
            section: 'Go to',
            keywords: 'ripped filed past',
            perform: () => void navigate({ to: '/history' }),
        },
        { id: 'go.settings', name: 'Go to settings', section: 'Go to', perform: () => void navigate({ to: '/settings' }) },
        {
            id: 'go.current-interface',
            name: 'Open the current interface',
            section: 'Go to',
            keywords: 'old v1',
            perform: () => window.location.assign('/'),
        },
    ]);
    return (
        <div className="min-h-dvh">
            <DiscSearch />
            <header className="sticky top-0 z-10 border-b border-line/60 bg-canvas/80 backdrop-blur-lg">
                <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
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
                    <nav aria-label="Screens" className="ml-auto flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                        <Link to="/review" className="text-muted hover:text-ink [&.active]:text-ink">
                            Review
                        </Link>
                        <Link to="/import" className="text-muted hover:text-ink [&.active]:text-ink">
                            Import
                        </Link>
                        <Link to="/history" className="text-muted hover:text-ink [&.active]:text-ink">
                            History
                        </Link>
                        <Link to="/settings" className="text-muted hover:text-ink [&.active]:text-ink">
                            Settings
                        </Link>
                        <a href="/" className="text-faint hover:text-ink">
                            Current interface
                        </a>
                    </nav>
                </div>
            </header>
            <main className="mx-auto max-w-4xl px-4 py-6">
                <RefreshProblem />
                <Outlet />
            </main>
        </div>
    );
}
