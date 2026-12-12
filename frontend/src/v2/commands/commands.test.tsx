import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CommandButton } from './CommandButton';
import { CommandPalette } from './CommandPalette';
import type { Command } from './types';
import { useCommands } from './useCommands';

function Screen({ commands }: { commands: Command[] }) {
    useCommands(commands);
    return (
        <>
            {commands.map((command) => (
                <CommandButton key={command.id} command={command} />
            ))}
        </>
    );
}

const renderScreen = (commands: Command[]) =>
    render(
        <CommandPalette>
            <Screen commands={commands} />
        </CommandPalette>,
    );

describe('commands', () => {
    it('a command runs from its button', () => {
        const perform = vi.fn();
        renderScreen([{ id: 'review.file', name: 'File the movie', perform }]);
        fireEvent.click(screen.getByRole('button', { name: 'File the movie' }));
        expect(perform).toHaveBeenCalledOnce();
    });

    it('a disabled command has a disabled button', () => {
        const perform = vi.fn();
        renderScreen([{ id: 'review.file', name: 'Choose 2 more', enabled: false, perform }]);
        expect(screen.getByRole('button', { name: 'Choose 2 more' })).toBeDisabled();
    });

    it('a command with a shortcut runs from the keyboard, and only while enabled', () => {
        const perform = vi.fn();
        const { rerender } = renderScreen([{ id: 'review.next', name: 'Next disc', shortcut: ['j'], perform }]);
        fireEvent.keyDown(window, { key: 'j' });
        expect(perform).toHaveBeenCalledOnce();

        rerender(
            <CommandPalette>
                <Screen commands={[{ id: 'review.next', name: 'Next disc', shortcut: ['j'], enabled: false, perform }]} />
            </CommandPalette>,
        );
        fireEvent.keyDown(window, { key: 'j' });
        expect(perform).toHaveBeenCalledOnce();
    });
});
