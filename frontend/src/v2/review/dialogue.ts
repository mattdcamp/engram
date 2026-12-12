export interface DialogueMovie {
    tmdb_id: number | null;
    name: string;
    year: number | string | null;
}

/** What listening to the feature said about the movie Engram picked. */
export interface DialogueResult {
    verdict: 'agrees' | 'disagrees' | 'unsure';
    sentence?: string | null;
    suggested?: DialogueMovie | null;
    excerpt?: string | null;
}

export function parseDialogueCheck(raw?: string | null): DialogueResult | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as DialogueResult;
        return ['agrees', 'disagrees', 'unsure'].includes(parsed.verdict) ? parsed : null;
    } catch {
        return null;
    }
}
