import { Link, Outlet, useNavigate } from '@tanstack/react-router';
import { CommandPalette } from './commands/CommandPalette';
import { DiscSearch } from './commands/DiscSearch';
import { useCommands } from './commands/useCommands';
import { RefreshProblem } from './ui/RefreshProblem';
import { SessionNotice } from './ui/SessionNotice';
import { useLiveConnection } from './live/liveConnection';
import { THEMES, useApplyTheme, useTheme } from './ui/theme';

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
    useApplyTheme();
    const [theme, setTheme] = useTheme();
    useCommands([
        { id: 'go.home', name: 'Go to discs', section: 'Go to', keywords: 'home dashboard', perform: () => void navigate({ to: '/' }) },
        { id: 'go.review', name: 'Go to the review queue', section: 'Go to', perform: () => void navigate({ to: '/review' }) },
        { id: 'go.import', name: 'Go to import', section: 'Go to', perform: () => void navigate({ to: '/import' }) },
        {
            id: 'go.history',
            name: 'Go to history',
            section: 'Go to',
            keywords: 'ripped added library filed past',
            perform: () => void navigate({ to: '/history' }),
        },
        {
            id: 'go.art',
            name: 'Go to art',
            section: 'Go to',
            keywords: 'poster backdrop logo artwork collections jellyfin plex library',
            perform: () => void navigate({ to: '/art' }),
        },
        { id: 'go.settings', name: 'Go to settings', section: 'Go to', perform: () => void navigate({ to: '/settings' }) },
        {
            id: 'go.old-interface',
            name: 'Open the old interface',
            section: 'Go to',
            keywords: 'v1 previous current',
            perform: () => window.location.assign('/v1'),
        },
        ...THEMES.map((choice) => ({
            id: `theme.${choice.value}`,
            name: `Theme: ${choice.label.toLowerCase()}`,
            section: 'Appearance',
            keywords: 'dark light mode colour color',
            enabled: theme !== choice.value,
            perform: () => setTheme(choice.value),
        })),
    ]);
    return (
        <div className="min-h-dvh">
            <DiscSearch />
            <header className="sticky top-0 z-10 border-b border-line bg-surface/95 backdrop-blur">
                <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5">
                    <Link to="/" className="flex items-center gap-2 font-semibold">
                        Engram
                        <span className="rounded-sm border border-line px-1 text-xs font-medium text-muted">v2</span>
                    </Link>
                    <span
                        role="status"
                        aria-label={connected ? 'Live' : 'Reconnecting'}
                        title={connected ? 'Live' : 'Reconnecting'}
                        className={`size-2 rounded-full ${connected ? 'bg-good' : 'animate-pulse bg-warn'}`}
                    />
                    <nav aria-label="Screens" className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-0.5 overflow-x-auto text-sm [scrollbar-width:none] sm:mx-0 sm:ml-auto sm:w-auto">
                        <Link to="/review" className="rounded-md px-2 py-1 whitespace-nowrap sm:px-2.5 text-muted hover:bg-raised hover:text-ink [&.active]:bg-raised [&.active]:font-medium [&.active]:text-ink [&.active]:shadow-[inset_0_-2px_0_var(--color-accent)]">
                            Review
                        </Link>
                        <Link to="/import" className="rounded-md px-2 py-1 whitespace-nowrap sm:px-2.5 text-muted hover:bg-raised hover:text-ink [&.active]:bg-raised [&.active]:font-medium [&.active]:text-ink [&.active]:shadow-[inset_0_-2px_0_var(--color-accent)]">
                            Import
                        </Link>
                        <Link to="/history" className="rounded-md px-2 py-1 whitespace-nowrap sm:px-2.5 text-muted hover:bg-raised hover:text-ink [&.active]:bg-raised [&.active]:font-medium [&.active]:text-ink [&.active]:shadow-[inset_0_-2px_0_var(--color-accent)]">
                            History
                        </Link>
                        <Link to="/art" className="rounded-md px-2 py-1 whitespace-nowrap sm:px-2.5 text-muted hover:bg-raised hover:text-ink [&.active]:bg-raised [&.active]:font-medium [&.active]:text-ink [&.active]:shadow-[inset_0_-2px_0_var(--color-accent)]">
                            Art
                        </Link>
                        <Link to="/settings" className="rounded-md px-2 py-1 whitespace-nowrap sm:px-2.5 text-muted hover:bg-raised hover:text-ink [&.active]:bg-raised [&.active]:font-medium [&.active]:text-ink [&.active]:shadow-[inset_0_-2px_0_var(--color-accent)]">
                            Settings
                        </Link>
                        <a href="/v1" className="rounded-md px-2 py-1 whitespace-nowrap sm:px-2.5 text-faint hover:bg-raised hover:text-ink">
                            Old interface
                        </a>
                    </nav>
                </div>
            </header>
            <main className="mx-auto max-w-4xl px-3 py-6">
                <SessionNotice />
                <RefreshProblem />
                <Outlet />
            </main>
        </div>
    );
}
