import { useSuspenseQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { jobQuery, reviewPlanQuery, type ReviewGroup, type ReviewTrack } from '../api/queries';
import { clock, jobName } from '../format';

const route = getRouteApi('/review/$jobId');

const ACTION_LABELS: Record<ReviewTrack['suggested_action'], string> = {
    feature: 'File as the movie',
    keep: 'Keep',
    assign: 'Needs an episode',
    extra: 'Extra',
    discard: 'Skip',
    wait: 'Working',
    none: '',
};

const ACTION_TONES: Partial<Record<ReviewTrack['suggested_action'], string>> = {
    feature: 'border-sv-cyan text-sv-cyan',
    keep: 'border-sv-green-dim text-sv-green',
    assign: 'border-sv-magenta text-sv-magenta',
    wait: 'border-sv-amber text-sv-amber',
};

function TrackRow({ track }: { track: ReviewTrack }) {
    const label = ACTION_LABELS[track.suggested_action];
    return (
        <li className="flex items-start gap-3 border-t border-sv-line px-4 py-2.5 first:border-t-0" data-track={track.title_index}>
            <span className="w-10 shrink-0 font-mono text-sm text-sv-ink-dim">#{track.title_index}</span>
            <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-baseline gap-x-3 font-mono text-sm">
                    <span className="text-sv-ink">{clock(track.duration_seconds)}</span>
                    {track.video_resolution && <span className="text-sv-ink-dim">{track.video_resolution}</span>}
                    {track.matched_episode && track.matched_episode !== 'extra' && (
                        <span className="text-sv-cyan-hi">{track.matched_episode}</span>
                    )}
                </p>
                <p className="mt-0.5 text-sm text-sv-ink-dim" data-reason={track.reason.code}>
                    {track.reason.text}
                </p>
            </div>
            {label && (
                <span
                    className={`shrink-0 border px-2 py-0.5 font-mono text-[11px] tracking-wider uppercase ${
                        ACTION_TONES[track.suggested_action] ?? 'border-sv-line-mid text-sv-ink-dim'
                    }`}
                >
                    {label}
                </span>
            )}
        </li>
    );
}

function Group({ group, tracks }: { group: ReviewGroup; tracks: Map<number, ReviewTrack> }) {
    const members = group.title_ids.map((id) => tracks.get(id)).filter((t): t is ReviewTrack => !!t);
    if (members.length === 0) return null;
    return (
        <details open={!group.collapsed} className="group border border-sv-line bg-sv-bg1" data-group={group.key}>
            <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 select-none hover:bg-sv-bg2">
                <span className="text-sv-ink-dim transition-transform group-open:rotate-90" aria-hidden>
                    ▸
                </span>
                <span className="font-mono text-xs tracking-[0.2em] text-sv-cyan uppercase">{group.label}</span>
                <span className="font-mono text-xs text-sv-ink-dim">{group.summary}</span>
            </summary>
            <ul>
                {members.map((track) => (
                    <TrackRow key={track.title_id} track={track} />
                ))}
            </ul>
        </details>
    );
}

/**
 * Review v2, read-only for now: the server's review plan for a disc. Each
 * group of tracks, why every track is where it is, what stops the disc being
 * filed, and the one action that would file it. Acting still happens on the
 * current review page.
 */
export function Review() {
    const { jobId } = route.useParams();
    const { data: job } = useSuspenseQuery(jobQuery(jobId));
    const { data: plan } = useSuspenseQuery(reviewPlanQuery(jobId));
    const tracks = new Map(plan.tracks.map((t) => [t.title_id, t]));
    const needYou = plan.tracks.filter((t) => t.suggested_action === 'assign').length;
    const kind = { movie: 'Movie', tv: 'TV' }[plan.content_type] ?? 'Unidentified';

    return (
        <div className="flex flex-col gap-3 pb-28">
            <header>
                <h1 className="text-lg font-semibold">{jobName(job)}</h1>
                <p className="font-mono text-xs text-sv-ink-dim">
                    {kind} · {plan.tracks.length} tracks{needYou ? ` · ${needYou} need you` : ''}
                </p>
                {plan.review_reason && <p className="mt-1 text-sm text-sv-ink-dim">{plan.review_reason}</p>}
            </header>

            {plan.blockers.length > 0 && (
                <ul className="flex flex-col gap-1" aria-label="What needs attention">
                    {plan.blockers.map((blocker) => (
                        <li
                            key={blocker.code}
                            data-blocker={blocker.code}
                            className={`border-l-2 px-3 py-2 text-sm ${
                                blocker.code === 'runtime_mismatch'
                                    ? 'border-sv-amber bg-sv-amber/5 text-sv-amber'
                                    : 'border-sv-magenta bg-sv-magenta/5 text-sv-ink'
                            }`}
                        >
                            {blocker.text}
                        </li>
                    ))}
                </ul>
            )}

            {plan.groups.map((group) => (
                <Group key={group.key} group={group} tracks={tracks} />
            ))}

            <footer className="fixed inset-x-0 bottom-0 border-t border-sv-line bg-sv-bg0/95 px-4 py-3 backdrop-blur pb-[max(0.75rem,env(safe-area-inset-bottom))]">
                <div className="mx-auto flex max-w-3xl items-center gap-3">
                    <button
                        type="button"
                        disabled
                        title="Review v2 is read-only for now"
                        className="flex-1 border border-sv-cyan/40 px-4 py-2.5 text-left text-sm text-sv-cyan/70"
                    >
                        {plan.primary_action.label}
                    </button>
                    <a href={`/review/${jobId}`} className="shrink-0 font-mono text-xs text-sv-cyan hover:text-sv-cyan-hi">
                        Act on the current page
                    </a>
                </div>
            </footer>
        </div>
    );
}
