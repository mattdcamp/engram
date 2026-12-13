import { useId, useState } from 'react';
import type { Comparison } from '../api/queries';
import { compareRows, verdictDetail, verdictText, verdictTone } from './compare';

/**
 * The copy already in the library beside this rip, for a track that would
 * replace it. One line (the verdict) until tapped, then two columns with the
 * rows that differ marked. It informs the choice only: nothing here picks
 * Skip, Keep both or Replace.
 */
export function LibraryCompare({ comparison, label }: { comparison: Comparison; label: string }) {
    const [open, setOpen] = useState(false);
    const id = useId();
    const detail = verdictDetail(comparison);
    const rows = compareRows(comparison);
    return (
        <div className="w-full min-w-0 text-xs" data-compare={comparison.verdict ?? 'unknown'}>
            <button
                type="button"
                aria-expanded={open}
                aria-controls={id}
                onClick={() => setOpen(!open)}
                className="flex w-full min-w-0 items-center gap-1.5 rounded-md border border-line px-2 py-1 text-left hover:bg-raised focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
                <span className="shrink-0 text-faint">In library:</span>
                <span className={`min-w-0 font-medium break-words ${verdictTone(comparison)}`} data-verdict>
                    {verdictText(comparison)}
                </span>
                {detail && <span className="min-w-0 break-words text-muted tabular-nums">· {detail}</span>}
                <svg
                    viewBox="0 0 16 16"
                    className={`ml-auto size-3.5 shrink-0 text-faint transition-transform ${open ? 'rotate-180' : ''}`}
                    aria-hidden
                >
                    <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
                <span className="sr-only">{open ? ' Hide' : ' Show'} the comparison for {label}</span>
            </button>
            {open && (
                <table id={id} className="mt-1 w-full table-fixed border-collapse tabular-nums" aria-label={`${label}: in library and this rip`}>
                    <colgroup>
                        <col className="w-[5.5rem]" />
                        <col />
                        <col />
                    </colgroup>
                    <thead>
                        <tr className="text-left text-faint">
                            <th scope="col" className="py-0.5 pr-2 font-normal">
                                <span className="sr-only">Fact</span>
                            </th>
                            <th scope="col" className="py-0.5 pr-2 font-medium">
                                In library
                            </th>
                            <th scope="col" className="py-0.5 font-medium">
                                This rip
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((row) => (
                            <tr key={row.label} className="border-t border-line align-top" data-differs={row.differs || undefined}>
                                <th scope="row" className="py-0.5 pr-2 text-left font-normal text-muted">
                                    {row.differs && (
                                        <span className="mr-1 text-warn" aria-label="differs">
                                            ●
                                        </span>
                                    )}
                                    {row.label}
                                </th>
                                <td className={`py-0.5 pr-2 break-words ${row.differs ? 'font-medium text-ink' : 'text-muted'}`}>{row.library}</td>
                                <td className={`py-0.5 break-words ${row.differs ? 'font-medium text-ink' : 'text-muted'}`}>{row.rip}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </div>
    );
}
