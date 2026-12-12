/**
 * What a disc carries about its identity, read from the job: the open
 * identity question, same-name twins, the AI's guess. The server ships each
 * as a raw JSON string, so every parser here is defensive and returns
 * nothing for a missing or malformed value.
 */
import type { Job } from '../api/queries';

export type Kind = 'movie' | 'tv';
/** A season number (0 is specials) or every season. */
export type Season = number | 'all';

/** A complete answer to "what is this disc?" before its season. */
export interface Choice {
    title: string;
    kind: Kind;
    tmdbId: number | null;
    year?: string;
    posterPath?: string | null;
}

export type PromptKind = 'name' | 'season' | 'reidentify';

/** The disc's open identity question (`identity_prompt_json`). */
export function parsePrompt(raw?: string | null): { kind: PromptKind; reason: string } | null {
    const value = parseJson(raw) as { kind?: unknown; reason?: unknown } | null;
    if (!value || typeof value !== 'object') return null;
    const { kind, reason } = value;
    if (kind !== 'name' && kind !== 'season' && kind !== 'reidentify') return null;
    return { kind, reason: typeof reason === 'string' ? reason : '' };
}

/** Same-name TMDB twins recorded when the disc was identified (`candidates_json`). */
export function parseCandidates(raw?: string | null): { tmdb_id: number; name: string; year?: string }[] {
    const value = parseJson(raw);
    if (!Array.isArray(value)) return [];
    return value
        .filter((c) => !!c && typeof c.tmdb_id === 'number' && typeof c.name === 'string')
        .map((c) => ({ tmdb_id: c.tmdb_id, name: c.name, year: typeof c.year === 'string' ? c.year : undefined }));
}

/** The AI identity check (`ai_identity_json`). */
export interface AiIdentity {
    status: 'pending' | 'ready' | 'applied' | 'none' | 'failed';
    content_type?: Kind;
    tmdb_id?: number;
    name?: string;
    year?: string;
    season?: number | null;
    confidence?: number;
    reason?: string;
}

export function parseAiIdentity(raw?: string | null): AiIdentity | null {
    const value = parseJson(raw) as AiIdentity | null;
    return value && typeof value === 'object' && typeof value.status === 'string' ? value : null;
}

/** "Firefly (2002), season 1 · TV show · 87% sure", as the current interface words it. */
export function describeAi(ai: AiIdentity): string {
    const year = ai.year ? ` (${ai.year})` : '';
    const season = ai.content_type === 'tv' && ai.season != null ? `, season ${ai.season}` : '';
    const kind = ai.content_type === 'tv' ? 'TV show' : 'movie';
    const sure = ai.confidence != null ? ` · ${Math.round(ai.confidence * 100)}% sure` : '';
    return `${ai.name}${year}${season} · ${kind}${sure}`;
}

/** "BLADE_RUNNER_DISC_1" → "Blade Runner": a volume label as search text. */
export function cleanLabel(label?: string | null): string {
    if (!label) return '';
    const text = label
        .replace(/[_.]+/g, ' ')
        .replace(/\bS(?:EASON)?\s*\d{1,2}\s*D(?:IS[CK])?\s*\d{1,2}\b/gi, ' ')
        .replace(/\bSEASON\s*\d{1,2}\b/gi, ' ')
        .replace(/\bD(?:IS[CK])?\s*\d{1,2}\b/gi, ' ')
        .replace(/\bS\d{1,2}\b/gi, ' ')
        .replace(/\b(?:BLU\s?RAY|BD|DVD|UHD|4K|WS|FS|WIDESCREEN)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (/[a-z]/.test(text)) return text;
    return text.toLowerCase().replace(/(^|\s)(\p{L})/gu, (_, space: string, letter: string) => space + letter.toUpperCase());
}

/** The best text to start searching with: the detected title, else the cleaned label. */
export function startText(job: Job): string {
    return job.detected_title?.trim() || cleanLabel(job.volume_label);
}

/** The season fields of an identity answer. A null season means "leave it", so "all" needs its flag. */
export function seasonBody(season: Season): { season: number | null; all_seasons?: true } {
    return season === 'all' ? { season: null, all_seasons: true } : { season };
}

export function seasonWords(season: Season): string {
    if (season === 'all') return 'all seasons';
    return season === 0 ? 'specials' : `season ${season}`;
}

/** The confirm button's words: "This is Blade Runner (1982)", "This is Firefly (2002), season 1". */
export function confirmLabel(choice: Choice, season: Season): string {
    const name = `${choice.title}${choice.year ? ` (${choice.year})` : ''}`;
    return choice.kind === 'tv' ? `This is ${name}, ${seasonWords(season)}` : `This is ${name}`;
}

function parseJson(raw?: string | null): unknown {
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}
