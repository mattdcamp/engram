import { describe, expect, it } from 'vitest';
import type { Job } from './api/queries';
import { jobName } from './format';

const job = (extra: Partial<Job>) => ({ id: 7, content_type: 'tv', volume_label: 'DISC', ...extra }) as Job;

describe('jobName', () => {
    it('names a TV disc by show and season', () => {
        expect(jobName(job({ tmdb_name: 'Firefly', detected_season: 1 }))).toBe('Firefly · Season 1');
    });

    it('calls season 0 Specials', () => {
        expect(jobName(job({ tmdb_name: 'Firefly', detected_season: 0 }))).toBe('Firefly · Specials');
    });

    it('names a film by title and year, and falls back to the label', () => {
        expect(jobName(job({ content_type: 'movie', tmdb_name: 'Alien', tmdb_year: 1979 }))).toBe('Alien (1979)');
        expect(jobName(job({ content_type: 'movie' }))).toBe('DISC');
    });
});
