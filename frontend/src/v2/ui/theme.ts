import { useEffect } from 'react';
import { usePreference } from '../api/preferences';

/** `system` follows the device; the other two hold v2 to one look. */
export type Theme = 'system' | 'dark' | 'light';

export const THEMES: { value: Theme; label: string; help: string }[] = [
    { value: 'system', label: 'Match the device', help: 'Dark when the device is in dark mode, light otherwise.' },
    { value: 'dark', label: 'Dark', help: 'Always dark.' },
    { value: 'light', label: 'Light', help: 'Always light.' },
];

/** The chosen theme, kept on the server like every other preference. */
export function useTheme(): [Theme, (theme: Theme) => void] {
    const [stored, setTheme] = usePreference<string>('appearance.theme', 'system');
    return [stored === 'dark' || stored === 'light' ? stored : 'system', setTheme];
}

/**
 * Holds the page to the chosen theme. Every colour is a `light-dark()` pair, so
 * `data-theme` on the root only has to pick the colour scheme (see `v2.css`).
 */
export function useApplyTheme() {
    const [theme] = useTheme();
    useEffect(() => {
        const root = document.documentElement;
        if (theme === 'system') delete root.dataset.theme;
        else root.dataset.theme = theme;
    }, [theme]);
}
