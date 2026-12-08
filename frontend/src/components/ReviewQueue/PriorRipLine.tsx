import { sv } from '../../app/components/synapse';
import { priorRipNote } from '../../app/components/priorRips';
import type { PriorRip } from '../../types';

/**
 * What became of this track the earlier times the disc was ripped: "In library
 * as …" or "Last time: …". Nothing when the disc was never ripped before. The
 * caller decides whether to show it (the Track details preference).
 */
export function PriorRipLine({ rips, testid }: { rips: PriorRip[] | undefined; testid?: string }) {
    const note = priorRipNote(rips);
    if (!note) return null;
    const color = note.tone === 'filed' ? sv.green : note.tone === 'failed' ? sv.magenta : sv.inkDim;
    return (
        <div
            data-testid={testid ?? 'prior-rip-line'}
            data-tone={note.tone}
            title={note.detail}
            style={{
                fontFamily: sv.mono,
                fontSize: 11,
                color,
                marginTop: 4,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
            }}
        >
            {note.text}
        </div>
    );
}
