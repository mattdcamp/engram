import { plural } from '../format';
import { activityOf, isWorking } from '../ui/trackActivity';

/** The line above the tracks while the AI works through several of them. */
export interface AiBatchLine {
    text: string;
    /** False once every track of the batch has its answer. */
    running: boolean;
}

/**
 * Where a run of AI checks stands: "AI check: 3 of 12 done · 2 working · 7 queued".
 *
 * `batch` is the tracks this page asked about together (null when it asked
 * about none), `asking` those it still awaits an answer for. Working and
 * queued are counted from what the server reports on each track, so after a
 * reload (which forgets the batch) the line still says what is running.
 */
export function aiBatchLine(
    batch: readonly number[] | null,
    asking: ReadonlySet<number>,
    titles: readonly { activity?: unknown }[],
): AiBatchLine | null {
    const checks = titles.map((t) => activityOf(t)).filter((a) => a?.source === 'ai_check');
    const working = checks.filter((a) => isWorking(a)).length;
    const queued = checks.length - working;
    const parts = [working ? `${working} working` : '', queued ? `${queued} queued` : ''].filter(Boolean);
    if (batch && batch.length > 0) {
        const done = batch.filter((id) => !asking.has(id)).length;
        if (done === batch.length) return { text: `AI check done: ${plural(batch.length, 'track')}.`, running: false };
        return { text: [`AI check: ${done} of ${batch.length} done`, ...parts].join(' · '), running: true };
    }
    // One track asked about on its own says enough on its row.
    if (checks.length < 2) return null;
    return { text: `AI check: ${parts.join(' · ')}`, running: true };
}
