import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId } from 'react';
import { reIdentifyMutation } from '../api/identity';
import { errorText, jobIdOfKey, jobsKey, type Job } from '../api/queries';
import { activeSetQuery, applySetMutation, SEASON_FROM, setNote } from '../api/sets';
import { FOCUS } from '../history/styles';
import { refreshSets } from './useSetActions';

const NOTE = 'rounded-md border px-3 py-1.5 text-sm break-words';

/**
 * What the active set did with a disc, on its card while the disc can still be
 * answered: the season it pre-filled (changed in one tap), or "Not part of
 * <set>?" with a tap to take it as part of the set anyway.
 */
export function DiscSetNote({ job }: { job: Job }) {
    const note = setNote(job);
    const answerable = job.state === 'ripping' || job.state === 'review_needed';
    const queryClient = useQueryClient();
    const { data } = useQuery({ ...activeSetQuery(), enabled: !!note && answerable });
    const settle = () => {
        void queryClient.invalidateQueries({ predicate: (q) => jobIdOfKey(q.queryKey) === job.id });
        void queryClient.invalidateQueries({ queryKey: jobsKey() });
        refreshSets(queryClient, note?.set_id);
    };
    const reIdentify = useMutation({ ...reIdentifyMutation(), onSuccess: settle });
    const apply = useMutation({ ...applySetMutation(), onSuccess: settle });
    const seasonId = useId();
    if (!note || !answerable) return null;
    const active = data?.box_set?.id === note.set_id ? data.box_set : null;
    const error = reIdentify.error ?? apply.error;
    const problem = error ? (
        <span role="alert" className="block text-bad">
            Couldn&apos;t change it: {errorText(error)}
        </span>
    ) : null;

    if (note.outcome === 'not_part') {
        if (!active || active.kind !== 'tv') return null;
        return (
            <p className={`${NOTE} border-warn/40 bg-warn/5 text-warn`}>
                Not part of {note.set_name}? {note.reason ? `${note.reason}. ` : ''}
                <button
                    type="button"
                    disabled={apply.isPending}
                    onClick={() => apply.mutate({ path: { set_id: note.set_id, job_id: job.id } })}
                    className={`font-medium text-accent underline underline-offset-2 disabled:opacity-50 ${FOCUS}`}
                >
                    {apply.isPending ? 'Applying…' : `It's part of ${note.set_name}`}
                </button>
                {problem}
            </p>
        );
    }

    if (note.outcome !== 'applied' || note.by === 'you') return null;

    if (job.content_type === 'movie') {
        // Named from its length alone: it rips, but waits in review before it
        // is added to the library.
        if (note.picked_by === 'runtime') {
            return (
                <p className={`${NOTE} border-warn/40 bg-warn/5 text-warn`}>
                    Named by {note.set_name} from its length. Check it before adding.
                </p>
            );
        }
        return (
            <p className={`${NOTE} border-line bg-raised/50 text-muted`}>
                Named from {note.set_name}: a match that is in the set.
            </p>
        );
    }

    const current = job.detected_season ?? null;
    const listed = active?.seasons.map((s) => s.season_number) ?? [];
    const around = current != null ? [current - 1, current, current + 1].filter((n) => n >= 1) : [1];
    const seasons = [...new Set([...listed, ...(listed.length ? [] : around), ...(current != null ? [current] : [])])].sort(
        (a, b) => a - b,
    );
    const prefilled = current != null && current === note.season;
    return (
        <div className={`${NOTE} flex flex-wrap items-center gap-x-2 gap-y-1 border-line bg-raised/50 text-muted`}>
            <span>
                {prefilled
                    ? `Season ${current} pre-filled by ${note.set_name}${note.season_source ? `, from ${SEASON_FROM[note.season_source]}` : ''}.`
                    : `From ${note.set_name}.`}
            </span>
            <label htmlFor={seasonId} className="sr-only">
                Season
            </label>
            <select
                id={seasonId}
                value={current ?? ''}
                disabled={reIdentify.isPending || job.tmdb_id == null}
                onChange={(e) =>
                    reIdentify.mutate({
                        path: { job_id: job.id },
                        body: {
                            title: job.tmdb_name ?? job.detected_title ?? note.set_name,
                            content_type: 'tv',
                            season: Number(e.target.value),
                            tmdb_id: job.tmdb_id,
                        },
                    })
                }
                className={`rounded-md border border-line bg-surface px-2 py-0.5 text-base text-ink sm:text-sm ${FOCUS}`}
            >
                {current == null && <option value="">Season</option>}
                {seasons.map((n) => (
                    <option key={n} value={n}>
                        S{n}
                    </option>
                ))}
            </select>
            {problem}
        </div>
    );
}
