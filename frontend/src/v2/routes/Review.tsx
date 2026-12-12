import { useSuspenseQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { jobQuery, reviewPlanQuery, type ReviewGroup, type ReviewTrack } from '../api/queries';
import { clock, jobName } from '../format';
import { Poster } from '../ui/Poster';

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
    feature: 'bg-accent text-on-accent',
    keep: 'bg-good/15 text-good',
    assign: 'bg-warn/15 text-warn',
    wait: 'bg-raised text-muted',
};

function TrackRow({ track }: { track: ReviewTrack }) {
    const label = ACTION_LABELS[track.suggested_action];
    const episode = track.matched_episode && track.matched_episode !== 'extra' ? track.matched_episode : null;
    return (
        <li className="flex items-center gap-4 px-4 py-3" data-track={track.title_index}>
            <span className="w-8 shrink-0 text-sm text-faint tabular-nums">#{track.title_index}</span>
            <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                    <span className="font-medium tabular-nums">{clock(track.duration_seconds)}</span>
                    {track.video_resolution && (
                        <span className="rounded bg-raised px-1.5 py-px text-[11px] font-medium text-muted">
                            {track.video_resolution}
                        </span>
                    )}
                    {episode && <span className="font-medium text-accent">{episode}</span>}
                </p>
                <p className="mt-0.5 text-sm text-muted" data-reason={track.reason.code}>
                    {track.reason.text}
                </p>
            </div>
            {label && (
                <span
                    className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-medium ${
                        ACTION_TONES[track.suggested_action] ?? 'text-faint'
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
        <details
            open={!group.collapsed}
            className="group overflow-hidden rounded-2xl bg-surface ring-1 ring-line/70"
            data-group={group.key}
        >
            <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3.5 select-none hover:bg-raised/50 [&::-webkit-details-marker]:hidden">
                <span className="font-semibold tracking-tight">{group.label}</span>
                <span className="text-sm text-muted">{group.summary}</span>
                <svg
                    viewBox="0 0 16 16"
                    className="ml-auto size-4 text-faint transition-transform group-open:rotate-180"
                    aria-hidden
                >
                    <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
            </summary>
            <ul className="divide-y divide-line/60 border-t border-line/60">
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
        <div className="flex flex-col gap-4 pb-32">
            <header className="flex items-end gap-4">
                <Poster job={job} className="w-20 sm:w-24" />
                <div className="min-w-0 pb-1">
                    <h1 className="text-2xl font-semibold tracking-tight text-balance">{jobName(job)}</h1>
                    <p className="mt-1 text-sm text-muted">
                        {kind} · {plan.tracks.length} tracks{needYou ? ` · ${needYou} need you` : ''}
                    </p>
                    {plan.review_reason && <p className="mt-2 text-sm text-muted">{plan.review_reason}</p>}
                </div>
            </header>

            {plan.blockers.length > 0 && (
                <ul className="flex flex-col gap-2" aria-label="What needs attention">
                    {plan.blockers.map((blocker) => (
                        <li
                            key={blocker.code}
                            data-blocker={blocker.code}
                            className={`rounded-xl px-4 py-3 text-sm ${
                                blocker.code === 'runtime_mismatch' ? 'bg-warn/10 text-warn' : 'bg-accent/10 text-ink'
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

            <footer className="fixed inset-x-0 bottom-0 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
                <div className="mx-auto flex max-w-4xl items-center gap-3 rounded-2xl bg-surface/90 p-2 pl-3 shadow-2xl ring-1 ring-line backdrop-blur-lg">
                    <a href={`/review/${jobId}`} className="text-sm text-muted hover:text-ink">
                        Act on the current page
                    </a>
                    <button
                        type="button"
                        disabled
                        title="Review v2 is read-only for now"
                        className="ml-auto truncate rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-on-accent disabled:opacity-50"
                    >
                        {plan.primary_action.label}
                    </button>
                </div>
            </footer>
        </div>
    );
}
