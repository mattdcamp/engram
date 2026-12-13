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

/** The top bar's colour (`--color-surface`) in each scheme: the browser and installed app paint their bars with it. */
export const BAR_COLOURS = { dark: '#16181d', light: '#ffffff' } as const;

/**
 * Point the `<meta name="theme-color">` tags (one per scheme, see index.html)
 * at the chosen theme: both get its colour while it is held to one, and each
 * its own scheme's colour while it follows the device.
 */
export function applyBarColour(theme: Theme, doc: Document = document) {
    for (const meta of doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
        const scheme = meta.getAttribute('media')?.includes('light') ? 'light' : 'dark';
        meta.content = BAR_COLOURS[theme === 'system' ? scheme : theme];
    }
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
        applyBarColour(theme);
    }, [theme]);
}
