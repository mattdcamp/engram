import { useRegisterActions, type Action } from 'kbar';
import { useEffect, useRef } from 'react';
import type { Command } from './types';

/**
 * Make these commands available in the command palette and to their keyboard
 * shortcuts for as long as the calling component is mounted. Disabled
 * commands are left out. Render their buttons with `CommandButton`.
 */
export function useCommands(commands: Command[]): void {
    // The palette keeps the registered action; run whatever the command is now.
    const latest = useRef(commands);
    useEffect(() => {
        latest.current = commands;
    });
    const available = commands.filter((command) => command.enabled !== false && !command.busy);
    const actions: Action[] = available.map(({ id, name, section, shortcut, keywords }) => ({
        id,
        name,
        section,
        shortcut,
        keywords,
        perform: () => {
            const current = latest.current.find((command) => command.id === id);
            if (current && current.enabled !== false && !current.busy) current.perform();
        },
    }));
    const signature = actions
        .map((a) => [a.id, a.name, a.section ?? '', (a.shortcut ?? []).join(' '), a.keywords ?? ''].join('|'))
        .join('\n');
    useRegisterActions(actions, [signature]);
}
