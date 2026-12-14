import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { recoveryQuery } from '../api/dashboard';
import { openStagingMutation } from '../api/history';
import { errorText } from '../api/queries';
import { plural } from '../format';
import { FOCUS } from './styles';

const SMALL = 'rounded-md border border-line bg-surface px-3 py-1 text-sm font-medium text-ink hover:bg-raised disabled:opacity-50';

/**
 * Where a failed disc's ripped files are, so they can be fetched or looked at by
 * hand: the path with a copy button, and "Open folder" only when the server says
 * it can (it opens a window on the machine running Engram, so it works only
 * from that machine, and not at all in a container).
 */
export function StagingFolder({ jobId }: { jobId: number }) {
    const { data } = useQuery(recoveryQuery(jobId));
    const [copied, setCopied] = useState<'yes' | 'no' | null>(null);
    const open = useMutation(openStagingMutation());
    const path = typeof data?.staging_path === 'string' ? data.staging_path : null;
    if (!path) return null;
    const exists = data?.staging_exists === true;
    const files = typeof data?.file_count === 'number' ? data.file_count : 0;
    const canOpen = data?.can_open === true;

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(path);
            setCopied('yes');
        } catch {
            setCopied('no');
        }
    };

    return (
        <section aria-label="Staging folder" className="rounded-lg border border-line bg-surface p-3" data-testid="staging-folder">
            <h2 className="text-sm font-medium text-muted">Staging folder</h2>
            <p className="mt-2 font-mono text-xs break-all text-ink" data-testid="staging-path">
                {path}
            </p>
            <p className="mt-1 text-sm text-muted">
                {exists
                    ? files > 0
                        ? `Holds ${plural(files, 'ripped file')}.`
                        : 'Holds no ripped video files.'
                    : 'This folder no longer exists.'}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
                <button type="button" onClick={copy} className={`${SMALL} ${FOCUS}`} data-testid="staging-copy">
                    Copy path
                </button>
                {canOpen && (
                    <button
                        type="button"
                        disabled={open.isPending}
                        onClick={() => open.mutate({ path: { job_id: jobId } })}
                        className={`${SMALL} ${FOCUS}`}
                        data-testid="staging-open"
                    >
                        {open.isPending ? 'Opening…' : 'Open folder'}
                    </button>
                )}
                <span role="status" className="text-sm text-muted">
                    {copied === 'yes' && 'Copied.'}
                    {copied === 'no' && "Couldn't copy. Select the path and copy it yourself."}
                    {open.isSuccess && 'Opened on the machine running Engram.'}
                </span>
            </div>
            {open.error && (
                <p role="alert" className="mt-2 rounded-md bg-bad/10 px-3 py-2 text-sm break-words text-bad">
                    {errorText(open.error)}
                </p>
            )}
        </section>
    );
}
