/**
 * Keyboard shortcuts on the review page. `shortcutFor` is the one place a key
 * gets its meaning and `REVIEW_KEYS` is what the `?` list shows, so the two
 * can't drift apart. Both are pure, so the key map is tested without a page.
 *
 * Rules: nothing fires while the person is typing (inputs, selects, text
 * areas, editable text, the episode pickers) or while any dialog is open; a
 * Ctrl/Cmd/Alt chord is left to the browser and the command palette
 * (Ctrl/Cmd+K), except Ctrl/Cmd+Enter; nothing irreversible is on a single
 * key. Ctrl/Cmd+Enter runs the card's main button exactly as a click does,
 * so a movie still asks first.
 */
import { useEffect, useRef } from 'react';

export type Shortcut =
    | { type: 'disc'; step: 1 | -1 }
    | { type: 'track'; step: 1 | -1 }
    | { type: 'tick' }
    | { type: 'guess' }
    | { type: 'extra' }
    | { type: 'discard' }
    | { type: 'picker' }
    | { type: 'primary' }
    | { type: 'help' };

export interface KeyInput {
    key: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    repeat?: boolean;
}

/** What a keypress means on the review page, or null when it isn't a shortcut. */
export function shortcutFor(e: KeyInput): Shortcut | null {
    if (e.ctrlKey || e.metaKey) {
        return e.key === 'Enter' && !e.altKey && !e.shiftKey && !e.repeat ? { type: 'primary' } : null;
    }
    if (e.altKey) return null;
    if (e.key === '?') return { type: 'help' };
    // A shifted letter is not a shortcut (that also keeps Caps Lock from firing them).
    if (e.shiftKey) return null;
    // Moving repeats while the key is held; the rest must not, or holding `x` would tick and untick.
    switch (e.key) {
        case 'ArrowDown':
            return { type: 'track', step: 1 };
        case 'ArrowUp':
            return { type: 'track', step: -1 };
        case 'j':
            return { type: 'disc', step: 1 };
        case 'k':
            return { type: 'disc', step: -1 };
    }
    if (e.repeat) return null;
    switch (e.key) {
        case 'x':
            return { type: 'tick' };
        case '1':
            return { type: 'guess' };
        case 'e':
            return { type: 'extra' };
        case 'd':
            return { type: 'discard' };
        case '/':
            return { type: 'picker' };
        default:
            return null;
    }
}

/** Inputs that take no text: focus on them leaves the shortcuts working. */
const NOT_TEXT = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file']);
const OWN_KEYS = new Set(['textbox', 'combobox', 'searchbox', 'listbox', 'option', 'menu', 'menuitem', 'slider', 'spinbutton']);

/** True when a key aimed at `target` belongs to it: text entry, selects, pickers and menus. */
export function isTyping(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    if (target instanceof HTMLInputElement) return !NOT_TEXT.has(target.type);
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
    if (target instanceof HTMLElement && (target.isContentEditable || target.getAttribute('contenteditable') === 'true')) {
        return true;
    }
    return OWN_KEYS.has(target.getAttribute('role') ?? '');
}

/** True while a dialog (a confirmation, the shortcut list, the command palette) is open over the page. */
export function dialogOpen(doc: Document = document): boolean {
    return !!doc.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
}

/**
 * Listen for the review shortcuts of the given types while mounted. The
 * handler runs with the latest props, so it can use the component's state.
 */
export function useReviewShortcuts(types: Shortcut['type'][], onShortcut: (shortcut: Shortcut) => void, enabled = true): void {
    const latest = useRef(onShortcut);
    useEffect(() => {
        latest.current = onShortcut;
    });
    const wanted = types.join(' ');
    useEffect(() => {
        if (!enabled) return;
        const listen = new Set(wanted.split(' '));
        const onKey = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing) return;
            const shortcut = shortcutFor(event);
            if (!shortcut || !listen.has(shortcut.type)) return;
            if (isTyping(event.target) || isTyping(document.activeElement) || dialogOpen()) return;
            event.preventDefault();
            latest.current(shortcut);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [wanted, enabled]);
}

export interface KeyDoc {
    /** Key caps, as shown. */
    keys: string[];
    description: string;
}

/** Every review shortcut, for the `?` list, in the order a disc is worked through. */
export const REVIEW_KEYS: KeyDoc[] = [
    { keys: ['↓', '↑'], description: 'Next or previous track' },
    { keys: ['X'], description: 'Tick or untick the track' },
    { keys: ['1'], description: 'Use the best guess for the track' },
    { keys: ['E'], description: 'Make the track an extra' },
    { keys: ['D'], description: 'Discard the track (when the disc is added)' },
    { keys: ['/'], description: "Type in the track's episode picker" },
    { keys: ['Ctrl/⌘', 'Enter'], description: "Press the open disc's main button (it asks first where the button does)" },
    { keys: ['J', 'K'], description: 'Next or previous disc' },
    { keys: ['?'], description: 'Show or hide this list' },
];
