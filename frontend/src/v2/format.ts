import type { Job } from './api/queries';

/** "Blade Runner (1982)", "Firefly · Season 1", "Firefly · Specials" for season 0, else the disc label. */
export function jobName(job: Job): string {
    const title = job.tmdb_name || job.detected_title || job.volume_label || `Job ${job.id}`;
    if (job.content_type === 'tv' && job.detected_season != null) {
        return job.detected_season === 0 ? `${title} · Specials` : `${title} · Season ${job.detected_season}`;
    }
    return job.tmdb_year ? `${title} (${job.tmdb_year})` : title;
}

/** 1:57:36, 14:10, 0:30. */
export function clock(seconds: number): string {
    const total = Math.max(0, Math.round(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = String(total % 60).padStart(2, '0');
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
}

/** "1 track", "8 tracks". */
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "under a minute left", "4 min left", "1 h 5 min left". */
export function timeLeft(seconds: number): string {
    if (seconds < 60) return 'under a minute left';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min left`;
    const rest = minutes % 60;
    return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''} left`;
}

/** [1, 2, 4, 5, 6] -> "E1-E2, E4-E6" (ranges as the user writes them). */
export function episodeList(numbers: number[]): string {
    const sorted = [...numbers].sort((a, b) => a - b);
    const parts: string[] = [];
    for (let i = 0; i < sorted.length; i++) {
        const start = sorted[i];
        while (i + 1 < sorted.length && sorted[i + 1] === sorted[i] + 1) i++;
        parts.push(start === sorted[i] ? `E${start}` : `E${start}-E${sorted[i]}`);
    }
    return parts.join(', ');
}
