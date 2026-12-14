import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { jobRecordQuery } from '../api/history';
import { FOCUS } from './styles';

const SUBTITLE_STATUS: Record<string, string> = {
    completed: 'Downloaded',
    partial: 'Some downloaded',
    failed: 'Download failed',
    downloading: 'Downloading',
};

/** "2 h 5 min", "14 min", "under a minute". */
function took(seconds: number): string {
    if (seconds < 60) return 'under a minute';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min`;
    const rest = minutes % 60;
    return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''}`;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
    return (
        <>
            <dt className="text-muted">{label}</dt>
            <dd className="min-w-0 break-words">{children}</dd>
        </>
    );
}

function Path({ children }: { children: string }) {
    return <span className="font-mono text-xs break-all">{children}</span>;
}

function CopyHash({ hash }: { hash: string }) {
    const [copied, setCopied] = useState<'yes' | 'no' | null>(null);
    return (
        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-mono text-xs" title={hash} data-testid="content-hash">
                {hash.slice(0, 16)}…
            </span>
            <button
                type="button"
                onClick={() =>
                    navigator.clipboard.writeText(hash).then(
                        () => setCopied('yes'),
                        () => setCopied('no'),
                    )
                }
                className={`rounded-md border border-line px-2 py-0.5 text-xs font-medium text-muted hover:bg-raised hover:text-ink ${FOCUS}`}
                data-testid="content-hash-copy"
            >
                Copy hash
            </button>
            <span role="status" className="text-xs text-muted">
                {copied === 'yes' && 'Copied.'}
                {copied === 'no' && "Couldn't copy."}
            </span>
        </span>
    );
}

/**
 * The job's own record on a History page, where it adds to what the page
 * already says: how long the disc took, its staging and library folders,
 * subtitle downloads, and the disc's content hash with its TheDiscDB match.
 */
export function DiscRecord({ jobId }: { jobId: number }) {
    const { data } = useQuery(jobRecordQuery(jobId));
    if (!data) return null;
    const started = data.created_at ? new Date(data.created_at).getTime() : NaN;
    const finished = data.completed_at ? new Date(data.completed_at).getTime() : NaN;
    const seconds = (finished - started) / 1000;
    const failed = data.state === 'failed';
    const subtitles = data.subtitle_status;
    const total = data.subtitles_total ?? 0;

    return (
        <section aria-label="Disc record" className="rounded-lg border border-line bg-surface p-3" data-testid="disc-record">
            <h2 className="text-sm font-medium text-muted">Disc record</h2>
            <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
                {Number.isFinite(seconds) && seconds > 0 && <Row label="Took">{took(seconds)}</Row>}
                {/* A failed disc's staging folder has its own panel, with copy and open. */}
                {data.staging_path && !failed && (
                    <Row label="Staging">
                        <Path>{data.staging_path}</Path>
                    </Row>
                )}
                {data.final_path && (
                    <Row label="Library">
                        <Path>{data.final_path}</Path>
                    </Row>
                )}
                {subtitles && (
                    <Row label="Subtitles">
                        <span data-testid="subtitles">
                            {SUBTITLE_STATUS[subtitles] ?? subtitles}
                            {total > 0 && (
                                <span className="text-muted">
                                    {' '}
                                    · {data.subtitles_downloaded ?? 0} of {total}
                                </span>
                            )}
                            {(data.subtitles_failed ?? 0) > 0 && <span className="text-bad"> · {data.subtitles_failed} failed</span>}
                        </span>
                    </Row>
                )}
                <Row label="Content hash">
                    {data.content_hash ? (
                        <CopyHash hash={data.content_hash} />
                    ) : (
                        <span className="text-muted">None (the scan may have stopped before it was worked out)</span>
                    )}
                </Row>
                {data.content_hash && (
                    <Row label="TheDiscDB">
                        {data.discdb_slug ? (
                            <span className="font-mono text-xs break-all" data-testid="discdb">
                                {data.discdb_slug}
                                {data.discdb_disc_slug ? ` / ${data.discdb_disc_slug}` : ''}
                            </span>
                        ) : (
                            <span className="text-muted" data-testid="discdb">
                                Not found
                            </span>
                        )}
                    </Row>
                )}
            </dl>
        </section>
    );
}
