import { KBarAnimator, KBarPortal, KBarPositioner, KBarProvider, KBarResults, KBarSearch, useMatches } from 'kbar';
import type { ReactNode } from 'react';

function Results() {
    const { results } = useMatches();
    return (
        <KBarResults
            items={results}
            onRender={({ item, active }) =>
                typeof item === 'string' ? (
                    <div className="px-3 pt-3 pb-1 text-xs font-medium text-faint">{item}</div>
                ) : (
                    <div
                        className={`flex items-center gap-2 px-3 py-1.5 text-sm ${active ? 'bg-raised text-ink' : 'text-muted'}`}
                    >
                        <span className="min-w-0 flex-1 break-words">{item.name}</span>
                        {item.shortcut?.map((key) => (
                            <kbd key={key} className="rounded bg-canvas px-1.5 py-0.5 font-sans text-[11px] text-faint border border-line">
                                {key}
                            </kbd>
                        ))}
                    </div>
                )
            }
        />
    );
}

/**
 * Holds every command the mounted screens have registered (`useCommands`) and
 * shows them in a searchable palette on Ctrl/Cmd+K.
 */
export function CommandPalette({ children }: { children: ReactNode }) {
    return (
        <KBarProvider options={{ enableHistory: false }}>
            <KBarPortal>
                <KBarPositioner className="z-50 bg-black/50 px-3 backdrop-blur-sm">
                    <KBarAnimator className="w-full max-w-xl overflow-hidden rounded-lg bg-surface shadow-lg border border-line">
                        <KBarSearch
                            defaultPlaceholder="What do you want to do?"
                            className="w-full border-b border-line bg-transparent px-3 py-2.5 text-base text-ink placeholder:text-faint focus:outline-none"
                        />
                        <div className="pb-2">
                            <Results />
                        </div>
                    </KBarAnimator>
                </KBarPositioner>
            </KBarPortal>
            {children}
        </KBarProvider>
    );
}
