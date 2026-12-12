import type { ReactNode } from 'react';
import type { Command } from './types';

const STYLES = {
    primary: 'rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-on-accent hover:opacity-90',
    quiet: 'rounded-full px-3 py-1.5 text-sm font-medium text-accent ring-1 ring-accent/40 hover:bg-accent/10',
    plain: 'rounded-lg px-3 py-1.5 text-sm text-muted hover:bg-raised hover:text-ink',
    danger: 'rounded-full px-3 py-1.5 text-sm font-medium text-bad ring-1 ring-bad/40 hover:bg-bad/10',
};

/** A button for a command: its name, disabled while it can't run or is running. */
export function CommandButton({
    command,
    look = 'quiet',
    className = '',
    children,
}: {
    command: Command;
    look?: keyof typeof STYLES;
    className?: string;
    /** Replaces the command's name as the label (e.g. an icon); the name stays the accessible name. */
    children?: ReactNode;
}) {
    const shortcut = command.shortcut?.join(' ');
    return (
        <button
            type="button"
            data-command={command.id}
            disabled={command.enabled === false || command.busy}
            onClick={command.perform}
            title={shortcut ? `${command.name} (${shortcut})` : undefined}
            aria-label={children ? command.name : undefined}
            className={`${STYLES[look]} focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
        >
            {children ?? (command.busy ? 'Working…' : command.name)}
        </button>
    );
}
