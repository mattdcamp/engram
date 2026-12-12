import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import {
    errorText,
    jobIdOfKey,
    jobQuery,
    jobsKey,
    reviewBatchMutation,
    reviewPlanQuery,
    reviewTitleMutation,
    rosterQuery,
    startRipMutation,
    type ReviewGroup,
    type ReviewPlan,
    type ReviewTrack,
} from '../api/queries';
import { jobName } from '../format';
import {
    codeFor,
    isDecidable,
    isFeatureCandidate,
    movieFeature,
    movieLabel,
    tvAction,
    type Choices,
    type Code,
} from '../review/decisions';
import { MovieConfirm } from '../review/MovieConfirm';
import { TrackRow, type TrackControl } from '../review/TrackRow';
import { Poster } from '../ui/Poster';

const route = getRouteApi('/review/$jobId');

function Group({
    group,
    tracks,
    control,
}: {
    group: ReviewGroup;
    tracks: Map<number, ReviewTrack>;
    control: (track: ReviewTrack) => TrackControl;
}) {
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
                    <TrackRow key={track.title_id} track={track} control={control(track)} />
                ))}
            </ul>
        </details>
    );
}

/** After an action: refresh this disc, and go home once it has left review. */
function useSettle(jobId: number) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    return async () => {
        await queryClient.invalidateQueries({ predicate: (q) => jobIdOfKey(q.queryKey) === jobId });
        void queryClient.invalidateQueries({ queryKey: jobsKey() });
        const job = await queryClient.fetchQuery({ ...jobQuery(jobId), staleTime: 0 });
        if (job.state !== 'review_needed') await navigate({ to: '/' });
    };
}

/** The one primary action and what the reviewer needs to do it. */
function usePrimary(plan: ReviewPlan, jobId: number, choices: Choices, moviePick: number | null) {
    const settle = useSettle(jobId);
    const [confirming, setConfirming] = useState(false);
    const reviewTitle = useMutation({ ...reviewTitleMutation(), onSuccess: settle });
    const reviewBatch = useMutation({ ...reviewBatchMutation(), onSuccess: settle });
    const startRip = useMutation({ ...startRipMutation(), onSuccess: settle });
    const path = { job_id: jobId };
    const action = plan.primary_action;
    const error = reviewTitle.error ?? reviewBatch.error ?? startRip.error;
    const busy = reviewTitle.isPending || reviewBatch.isPending || startRip.isPending;
    const base = { error: error ? errorText(error) : null, busy, conflicts: new Set<number>() as ReadonlySet<number> };

    if (action.code === 'start_rip') {
        return { ...base, label: action.label, enabled: true, run: () => startRip.mutate({ path }) };
    }
    if (action.code === 'file_movie') {
        const feature = movieFeature(plan, moviePick);
        const label = feature ? movieLabel(plan, feature) : action.label;
        const warning = plan.blockers.find((b) => b.code === 'runtime_mismatch')?.text;
        const confirm =
            confirming && feature ? (
                <MovieConfirm
                    title={label}
                    warning={warning}
                    busy={reviewTitle.isPending}
                    onCancel={() => setConfirming(false)}
                    onConfirm={(edition) =>
                        reviewTitle.mutate(
                            { path, body: { title_id: feature.title_id, edition: edition || null } },
                            { onSettled: () => setConfirming(false) },
                        )
                    }
                />
            ) : null;
        return { ...base, label, enabled: action.enabled && !!feature, run: () => setConfirming(true), confirm };
    }
    if (plan.content_type === 'tv' && ['choose', 'fix_conflicts', 'file_episodes'].includes(action.code)) {
        const tv = tvAction(plan, choices);
        return {
            ...base,
            conflicts: tv.conflicts,
            label: tv.label,
            enabled: tv.enabled,
            run: () => reviewBatch.mutate({ path, body: { decisions: tv.decisions } }),
        };
    }
    return { ...base, label: action.label, enabled: false, run: () => {} };
}

/**
 * Review v2: the server's review plan for a disc, and the decisions on it.
 * Every track shows why it is where it is. A movie files one cut (the plan's
 * pick, or another); a TV disc takes an episode, Extra or Skip per track and
 * files them together. Anything not covered here (naming the disc, library
 * conflicts, AI matching) is still on the current review page.
 */
export function Review() {
    const { jobId } = route.useParams();
    const { data: job } = useSuspenseQuery(jobQuery(jobId));
    const { data: plan } = useSuspenseQuery(reviewPlanQuery(jobId));
    const isTv = plan.content_type === 'tv';
    const { data: roster } = useQuery({ ...rosterQuery(jobId), enabled: isTv });
    const [choices, setChoices] = useState<Choices>(new Map());
    const [moviePick, setMoviePick] = useState<number | null>(null);
    const primary = usePrimary(plan, jobId, choices, moviePick);

    const reviewing = plan.job_state === 'review_needed';
    const tracks = new Map(plan.tracks.map((t) => [t.title_id, t]));
    const needYou = plan.tracks.filter((t) => t.suggested_action === 'assign').length;
    const kind = { movie: 'Movie', tv: 'TV' }[plan.content_type] ?? 'Unidentified';
    const feature = plan.primary_action.code === 'file_movie' ? movieFeature(plan, moviePick) : null;
    const episodes = roster?.available ? (roster.episodes ?? null) : null;

    const control = (track: ReviewTrack): TrackControl => {
        if (!reviewing) return { kind: 'none' };
        if (feature && isFeatureCandidate(track)) {
            return { kind: 'movie', chosen: track.title_id === feature.title_id, onChoose: () => setMoviePick(track.title_id) };
        }
        if (isTv && isDecidable(track)) {
            return {
                kind: 'episode',
                code: codeFor(track, choices),
                roster: episodes,
                conflict: primary.conflicts.has(track.title_id),
                onChange: (code: Code) => setChoices((prev) => new Map(prev).set(track.title_id, code)),
            };
        }
        return { kind: 'none' };
    };

    return (
        <div className="flex flex-col gap-4 pb-36">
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
                <Group key={group.key} group={group} tracks={tracks} control={control} />
            ))}

            <footer className="fixed inset-x-0 bottom-0 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
                <div className="mx-auto max-w-4xl rounded-2xl bg-surface/90 p-2 pl-3 shadow-2xl ring-1 ring-line backdrop-blur-lg">
                    {primary.error && (
                        <p role="alert" className="px-1 pt-1 pb-2 text-sm text-bad">
                            {primary.error}
                        </p>
                    )}
                    <div className="flex items-center gap-3">
                        <a href={`/review/${jobId}`} className="text-sm text-muted hover:text-ink">
                            More on the current page
                        </a>
                        <button
                            type="button"
                            disabled={!primary.enabled || primary.busy}
                            onClick={primary.run}
                            className="ml-auto truncate rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-on-accent hover:opacity-90 disabled:opacity-50"
                        >
                            {primary.busy ? 'Working…' : primary.label}
                        </button>
                    </div>
                </div>
            </footer>
            {'confirm' in primary && primary.confirm}
        </div>
    );
}
