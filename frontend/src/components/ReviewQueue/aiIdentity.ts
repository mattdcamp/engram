/**
 * The AI identity check's state and pick, as the backend stores it on the job
 * (`ai_identity_json`, setting `ai_identity_suggestions`).
 */
export interface AiIdentity {
    status: 'pending' | 'ready' | 'applied' | 'none' | 'failed';
    content_type?: 'movie' | 'tv';
    tmdb_id?: number;
    name?: string;
    year?: string;
    season?: number | null;
    confidence?: number;
    reason?: string;
    auto_accept_blocked?: string;
}

export function parseAiIdentity(raw?: string | null): AiIdentity | null {
    if (!raw) return null;
    try {
        const v = JSON.parse(raw);
        return v && typeof v === 'object' && typeof v.status === 'string' ? (v as AiIdentity) : null;
    } catch {
        return null;
    }
}
