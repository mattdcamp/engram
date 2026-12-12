/**
 * A command: one thing the user can do, defined once. The same definition
 * drives its button, the command palette (Ctrl/Cmd+K) and, when `shortcut`
 * is set, its keyboard shortcut. Add a shortcut by adding that field; nothing
 * else changes.
 */
export interface Command {
    /** Stable id, namespaced by area: `review.file`, `disc.cancel`, `go.home`. */
    id: string;
    /** What it does, as shown on its button and in the palette. */
    name: string;
    /** Palette group, e.g. "Review", "Go to". */
    section?: string;
    /** Keys in kbar's format: `['f']`, `['g', 'h']` (a sequence), `['$mod+Enter']`. */
    shortcut?: string[];
    /** Extra words the palette search matches. */
    keywords?: string;
    /** False while it can't run; it is then disabled on buttons and left out of the palette. Default true. */
    enabled?: boolean;
    /** True while it is running. */
    busy?: boolean;
    perform: () => void;
}
