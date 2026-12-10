import { useEffect, useState } from 'react';

/**
 * Season numbers TMDB lists for a TV show (0 is specials), so the identify
 * dialog can flag a show that has no season the disc names, such as a
 * one-season miniseries offered for a "Season 3" disc of the same-name series.
 */

const cache = new Map<number, Promise<number[] | null>>();

/** One request per show per page load; a failed lookup is retried next time. */
export function fetchShowSeasons(tmdbId: number): Promise<number[] | null> {
    let pending = cache.get(tmdbId);
    if (!pending) {
        pending = fetch(`/api/tmdb/tv/${tmdbId}/seasons`)
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
                const nums = data?.season_numbers;
                if (!Array.isArray(nums)) {
                    cache.delete(tmdbId);
                    return null;
                }
                return nums.filter((n): n is number => typeof n === 'number');
            })
            .catch(() => {
                cache.delete(tmdbId);
                return null;
            });
        cache.set(tmdbId, pending);
    }
    return pending;
}

/** For tests. */
export function resetShowSeasonsCache(): void {
    cache.clear();
}

/** "no Season 3" (or "no specials") when the show lacks the season, else null. */
export function missingSeasonNote(seasons: number[] | null | undefined, season: number | null): string | null {
    if (seasons == null || season == null) return null;
    if (seasons.includes(season)) return null;
    return season === 0 ? 'no specials' : `no Season ${season}`;
}

/** "1 season" / "seasons 1–4" (specials not counted). */
export function seasonsSummary(seasons: number[]): string {
    const regular = seasons.filter((n) => n > 0);
    if (regular.length === 0) return 'only specials';
    if (regular.length === 1) return `only Season ${regular[0]}`;
    return `seasons ${regular[0]}–${regular[regular.length - 1]}`;
}

/** A form's season text as a number (0 = specials), or null when blank/invalid. */
export function seasonFromText(text: string): number | null {
    return /^\d+$/.test(text.trim()) ? parseInt(text, 10) : null;
}

/** Looks up the seasons of each show id; entries appear as lookups finish. */
export function useShowSeasons(ids: number[]): Record<number, number[] | null> {
    const [seasons, setSeasons] = useState<Record<number, number[] | null>>({});
    const key = [...new Set(ids)].sort((a, b) => a - b).join(',');

    useEffect(() => {
        if (!key) return;
        let cancelled = false;
        for (const id of key.split(',').map(Number)) {
            void fetchShowSeasons(id).then((nums) => {
                if (!cancelled) setSeasons((prev) => (prev[id] === nums ? prev : { ...prev, [id]: nums }));
            });
        }
        return () => {
            cancelled = true;
        };
    }, [key]);

    return seasons;
}
