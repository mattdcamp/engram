import type { Job } from './api/queries';

/** "Blade Runner (1982)", "Firefly · Season 1", else the disc label. */
export function jobName(job: Job): string {
    const title = job.tmdb_name || job.detected_title || job.volume_label || `Job ${job.id}`;
    if (job.content_type === 'tv' && job.detected_season != null) return `${title} · Season ${job.detected_season}`;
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
