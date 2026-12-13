/**
 * The quick-approve screen: where the "disc needs review" alert opens when
 * quick approve is on (`push_quick_approve`). What the disc is, what one tap
 * adds and what it skips (and why), one "Add to library" button, and a way
 * to the full review.
 *
 * The server decides (`GET /api/jobs/{id}/quick-approve`, the same rule the
 * alert's action uses) and decides again on the tap; the tap sends the digest
 * shown, so a disc that changed in between is never added unseen. Episodes
 * already in the library are skipped, never replaced: replacing is on the
 * full review page, beside the comparison.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { quickApprove, quickApproveKey, quickApproveQuery, type QuickItem } from '../api/push';
import { errorText, jobQuery, jobsKey, reviewPlanKey } from '../api/queries';
import { plural } from '../format';
import { Poster } from '../ui/Poster';
import { ProgressBar } from '../ui/ProgressBar';

const linkClass =
    'flex min-h-12 items-center justify-center rounded-md border border-line bg-surface px-4 text-base font-medium text-ink hover:bg-raised focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none';

function Items({ title, items, showWhy }: { title: string; items: QuickItem[]; showWhy?: boolean }) {
    if (items.length === 0) return null;
    return (
        <section aria-label={title} className="flex flex-col gap-1">
            <h2 className="text-sm font-semibold text-muted">
                {title} ({items.length})
            </h2>
            <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
                {items.map((item) => (
                    <li key={item.title_id} className="flex items-baseline gap-3 px-3 py-2 text-sm">
                        <span className="w-8 shrink-0 text-faint">#{item.title_index}</span>
                        <span className="font-medium">{item.label}</span>
                        {showWhy && item.why && <span className="ml-auto text-right text-muted">{item.why}</span>}
                    </li>
                ))}
            </ul>
        </section>
    );
}

export function QuickApprove({ jobId }: { jobId: number }) {
    const queryClient = useQueryClient();
    const quick = useQuery(quickApproveQuery(jobId));
    const { data: job } = useQuery(jobQuery(jobId));
    const data = quick.data;

    const add = useMutation({
        mutationFn: () => quickApprove(jobId, data!.digest),
        onSettled: () => {
            void queryClient.invalidateQueries({ queryKey: jobsKey() });
            void queryClient.invalidateQueries({ queryKey: reviewPlanKey(jobId) });
        },
        // Refused: show the disc as it is now, with the reason.
        onError: () => void queryClient.invalidateQueries({ queryKey: quickApproveKey(jobId) }),
    });

    const fullReview = (
        <Link to="/review/$jobId" params={{ jobId }} className={linkClass}>
            Open full review
        </Link>
    );

    let body;
    if (add.isSuccess) {
        body = (
            <>
                <p role="status" className="text-base text-good">
                    {add.data.message}
                </p>
                <Link to="/history/$jobId" params={{ jobId }} className={linkClass}>
                    Open in History
                </Link>
                <Link to="/review" className={linkClass}>
                    Review queue
                </Link>
            </>
        );
    } else if (!data) {
        body = quick.error ? (
            <>
                <p role="alert" className="text-sm break-words text-bad">
                    Couldn&apos;t load this disc: {errorText(quick.error)}
                </p>
                {fullReview}
            </>
        ) : (
            <ProgressBar value={null} label="Checking this disc" />
        );
    } else {
        body = (
            <>
                {!data.ready && (
                    <p role="status" data-reason className="rounded-md border border-line bg-raised/50 px-3 py-2 text-sm break-words">
                        {data.reason ?? 'Needs a look on the full review.'}
                    </p>
                )}
                {data.ready && (
                    <>
                        <Items title="Adding" items={data.adding} />
                        <Items title="Skipping" items={data.skipping} showWhy />
                        {data.deletes_rips > 0 && (
                            <p className="text-sm text-muted">Deletes {plural(data.deletes_rips, 'other rip')} from staging.</p>
                        )}
                    </>
                )}
                {add.isError && (
                    <p role="alert" className="text-sm break-words text-bad">
                        Not added: {errorText(add.error)}
                    </p>
                )}
                <div className="sticky bottom-0 -mx-4 mt-auto flex flex-col gap-2 border-t border-line bg-surface/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur">
                    {data.ready && (
                        <button
                            type="button"
                            disabled={add.isPending}
                            onClick={() => add.mutate()}
                            className="min-h-12 rounded-md border border-accent bg-accent px-4 text-base font-semibold text-on-accent hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            {add.isPending ? 'Adding…' : 'Add to library'}
                        </button>
                    )}
                    {fullReview}
                </div>
            </>
        );
    }

    return (
        <div className="mx-auto flex min-h-[70dvh] w-full max-w-md flex-col gap-4 px-4 py-4" data-quick-approve={jobId}>
            <div className="flex items-center gap-3">
                {job && <Poster job={job} className="w-14" />}
                <div className="min-w-0">
                    <h1 className="text-lg font-semibold break-words">{data?.name ?? (add.data?.name || 'Disc review')}</h1>
                    <p className="text-sm text-muted">Quick approve</p>
                </div>
            </div>
            {body}
        </div>
    );
}

/** The route's page: `/review/$jobId/quick`. */
export function QuickApproveRoute() {
    const { jobId } = useParams({ from: '/review/$jobId/quick' });
    return <QuickApprove key={jobId} jobId={jobId} />;
}
