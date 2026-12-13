/** How a review source (`identity_sources`, a track's `sources`) reads as a badge. */
import type { ReviewSource } from '../api/queries';

/**
 * Confidence tones, from the backend's own lines: at or above 75% a TV match is
 * kept as it stands (review_plan.LOW_CONFIDENCE); below 50% the matcher's
 * answer is weak enough for a DiscDB mapping to replace it
 * (matching_coordinator.DISCDB_FALLBACK_ASR_FLOOR).
 */
export const HIGH_CONFIDENCE = 0.75;
export const LOW_CONFIDENCE = 0.5;

export const STANCE_WORDS: Record<ReviewSource['stance'], string> = {
    picked: 'Picked',
    agrees: 'Agrees',
    disagrees: 'Disagrees',
    unsure: 'Not sure',
    info: 'Info',
};

export function percent(confidence: number): string {
    return `${Math.round(confidence * 100)}%`;
}

/** The badge's tone: by its confidence, else by its stance. */
export function sourceTone(source: ReviewSource): string {
    const { confidence } = source;
    if (confidence != null) {
        if (confidence >= HIGH_CONFIDENCE) return 'border-good/40 text-good';
        if (confidence >= LOW_CONFIDENCE) return 'border-warn/40 text-warn';
        return 'border-bad/40 text-bad';
    }
    if (source.stance === 'disagrees') return 'border-warn/40 text-warn';
    return 'border-line text-ink';
}

/** "AI 95%", "DiscDB": what the badge says. */
export function badgeText(source: ReviewSource): string {
    return source.confidence != null ? `${source.label} ${percent(source.confidence)}` : source.label;
}
