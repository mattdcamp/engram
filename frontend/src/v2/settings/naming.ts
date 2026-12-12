/** Naming presets and a preview of what a format makes, for the Naming section. */

export interface NamingPreset {
    id: string;
    label: string;
    season: string;
    episode: string;
}

/** Same presets as the current interface. "Custom" is any other pair. */
export const NAMING_PRESETS: NamingPreset[] = [
    { id: 'plex', label: 'Plex', season: 'Season {season:02d}', episode: '{show} - S{season:02d}E{episode:02d}' },
    { id: 'kodi', label: 'Kodi', season: 'Season {season:d}', episode: '{show} - S{season:02d}E{episode:02d}' },
    { id: 'minimal', label: 'Minimal', season: 'S{season:02d}', episode: '{show} - S{season:02d}E{episode:02d}' },
];

export function presetOf(season: string, episode: string): string {
    return NAMING_PRESETS.find((p) => p.season === season && p.episode === episode)?.id ?? 'custom';
}

const SAMPLE: Record<string, string | number> = {
    show: 'Firefly',
    title: 'Blade Runner',
    year: 1982,
    tmdb_id: 78,
    season: 1,
    episode: 5,
    episode_title: 'Safe',
    edition: "Director's Cut",
};

/**
 * A rough rendering of a Python format string with sample values: enough to
 * show the shape of a name ("{season:02d}" -> "01", "{{" -> "{").
 */
export function previewFormat(format: string, sample: Record<string, string | number> = SAMPLE): string {
    return format
        .replace(/\{\{|\}\}|\{(\w+)(?::0?(\d*)d)?\}/g, (match, name: string | undefined, width: string | undefined) => {
            if (match === '{{') return '{';
            if (match === '}}') return '}';
            const value = sample[name!];
            if (value === undefined) return match;
            return width ? String(value).padStart(Number(width), '0') : String(value);
        });
}
