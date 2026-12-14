/** Words for a track's audio languages and its earlier rips, for the track facts line. */
import type { Title } from '../api/queries';

export type PriorRip = NonNullable<Title['ripped_before']>[number];

const languageNames = (() => {
    try {
        return new Intl.DisplayNames(['en'], { type: 'language' });
    } catch {
        return null;
    }
})();

/** "English" for "en"; the code itself when the browser doesn't know it. */
export function languageName(code: string): string {
    try {
        return languageNames?.of(code) ?? code;
    } catch {
        return code;
    }
}

function describeRip(rip: PriorRip): string {
    switch (rip.outcome) {
        case 'filed':
            return rip.filed_as ? `in the library as ${rip.filed_as}` : 'in the library';
        case 'extra':
            return rip.filed_as ? `in the library as extra ${rip.filed_as}` : 'in the library as an extra';
        case 'skipped':
            return 'skipped';
        case 'discarded':
            return 'ripped, then discarded';
        case 'did_not_rip':
            return 'did not rip (read error or stall)';
        case 'in_review':
            return 'waiting in review';
        default:
            return 'not added (job cancelled or failed)';
    }
}

export interface PriorRipNote {
    text: string;
    tone: 'library' | 'failed' | 'other';
    /** Every earlier rip, one per line. */
    detail: string;
}

/**
 * What to say about the same track's earlier rips of this disc (newest first,
 * as the server sends them). A copy in the library matters most when deciding
 * whether to rip a track again, so it wins over a newer rip that went nowhere;
 * otherwise the newest rip speaks.
 */
export function priorRipNote(rips: PriorRip[] | undefined): PriorRipNote | null {
    if (!rips || rips.length === 0) return null;
    const detail = rips.map((rip) => `Job ${rip.job_id}: ${describeRip(rip)}`).join('\n');
    const kept = rips.find((rip) => rip.outcome === 'filed' || rip.outcome === 'extra');
    const told = kept ?? rips[0];
    const more = rips.length > 1 ? ` and ${rips.length - 1} more` : '';
    return {
        text: `${describeRip(told)} (job ${told.job_id})${more}`,
        tone: kept ? 'library' : told.outcome === 'did_not_rip' ? 'failed' : 'other',
        detail,
    };
}
