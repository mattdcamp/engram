/** Server paths (Windows or POSIX), split for breadcrumbs and short names; preview sums. */
import type { Preview } from '../api/importing';

export interface Crumb {
    name: string;
    path: string;
}

/** `C:\Media\TV` → C:\, Media, TV; `/mnt/media` → /, mnt, media. Each crumb carries its full path. */
export function crumbs(cwd: string): Crumb[] {
    const windows = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('\\\\');
    const sep = windows ? '\\' : '/';
    const parts = cwd.split(/[\\/]/).filter(Boolean);
    if (windows && cwd.startsWith('\\\\')) {
        // \\server\share is the root of a network path.
        const root = `\\\\${parts.slice(0, 2).join('\\')}\\`;
        return [{ name: root, path: root }, ...rest(root, parts.slice(2), sep)];
    }
    if (windows) {
        const root = `${parts[0]}\\`;
        return [{ name: root, path: root }, ...rest(root, parts.slice(1), sep)];
    }
    return [{ name: '/', path: '/' }, ...rest('/', parts, sep)];
}

function rest(root: string, parts: string[], sep: string): Crumb[] {
    return parts.map((name, i) => ({ name, path: root + parts.slice(0, i + 1).join(sep) }));
}

/** The last part of a path: its folder or file name. */
export function leaf(path: string): string {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? path;
}

/** 4.2 GB, 23 GB, 812 MB. */
export function size(bytes: number): string {
    const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1000 && unit < units.length - 1) {
        value /= 1000;
        unit += 1;
    }
    const digits = unit === 0 || value >= 10 ? 0 : 1;
    return `${value.toFixed(digits)} ${units[unit]}`;
}

/** Jobs, files that will be imported and their size, for one preview. */
export function previewTotals(preview: Preview) {
    return {
        jobs: preview.total_jobs,
        files: preview.units.reduce((n, u) => n + u.file_count, 0),
        backups: preview.disc_images.length,
        bytes:
            preview.units.reduce((n, u) => n + u.total_bytes, 0) +
            preview.disc_images.reduce((n, d) => n + d.total_bytes, 0),
    };
}
