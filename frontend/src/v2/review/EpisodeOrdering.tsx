import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SeasonRosterResponse } from '../api/generated/types.gen';
import { dismissTvdbSuggestion, invalidateRoster, setEpisodeNamespace, setShowOrdering } from '../api/ordering';
import { errorText, jobsKey, reviewPlanKey, titlesKey } from '../api/queries';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import {
    effectiveOrdering,
    orderingHeading,
    orderingMove,
    orderingNote,
    tvdbSuggestion,
    type OrderingMove,
} from './ordering';

type NumberingMove = Extract<OrderingMove, { kind: 'numbering' }>;

/** TheTVDB's free tier asks for this wherever its data is shown. */
function TvdbAttribution() {
    return (
        <span className="text-xs text-faint">
            Episode data:{' '}
            <a href="https://thetvdb.com" target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">
                TheTVDB
            </a>
        </span>
    );
}

const BUTTON =
    'rounded-md border px-2.5 py-1 text-sm focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50';

/**
 * A TV disc's episode ordering, in review: the show's order (aired, DVD, ...)
 * for its file names, TheTVDB's numbering for this disc, the suggestion to
 * switch when TheTVDB numbers the season differently, and a retry of the
 * numbering in use. Moves that match the disc again ask first, since the
 * choices on the page are dropped.
 */
export function EpisodeOrdering({
    jobId,
    roster,
    onRematching,
}: {
    jobId: number;
    roster: SeasonRosterResponse;
    /** The disc is being matched again: the choices on the page no longer apply. */
    onRematching: () => void;
}) {
    const queryClient = useQueryClient();
    const [asking, setAsking] = useState<NumberingMove | null>(null);
    const showId = roster.show_id ?? null;

    const refresh = (all: boolean) =>
        Promise.all([
            invalidateRoster(queryClient, jobId),
            // File names follow the ordering: ask again where the tracks would go.
            queryClient.invalidateQueries({ queryKey: ['review-destinations', jobId] }),
            ...(all
                ? [
                      queryClient.invalidateQueries({ queryKey: reviewPlanKey(jobId) }),
                      queryClient.invalidateQueries({ queryKey: titlesKey(jobId) }),
                      queryClient.invalidateQueries({ queryKey: jobsKey() }),
                  ]
                : []),
        ]);

    const change = useMutation({
        mutationFn: async (move: OrderingMove) => {
            if (move.kind === 'show') {
                if (showId == null) return;
                await setShowOrdering(showId, move.ordering);
                await refresh(false);
                return;
            }
            if (move.kind !== 'numbering') return;
            await setEpisodeNamespace(jobId, move.namespace);
            // Matching has started: a follow-up show order is not worth failing the move over.
            if (move.then && showId != null) await setShowOrdering(showId, move.then).catch(() => {});
            onRematching();
            await refresh(true);
        },
        onSettled: () => setAsking(null),
    });
    const dismiss = useMutation({
        mutationFn: async () => {
            if (showId == null) return;
            await dismissTvdbSuggestion(showId);
            await invalidateRoster(queryClient, jobId);
        },
    });

    const pick = (ordering: string) => {
        const move = orderingMove(roster, ordering);
        if (move.kind === 'numbering') setAsking(move);
        else change.mutate(move);
    };

    const heading = orderingHeading(roster);
    const suggestion = showId != null ? tvdbSuggestion(roster.tvdb_suggestion) : null;
    const current = effectiveOrdering(roster);
    const options = roster.ordering_options ?? [];
    const diverges = options.find((o) => o.ordering === current)?.diverges ?? false;
    const busy = change.isPending || dismiss.isPending;
    const failure = change.error ?? dismiss.error;
    if (!heading && !suggestion && !roster.namespace_note) return null;

    return (
        <div className="flex flex-col gap-2 border-t border-line px-3 py-2 text-sm" data-ordering>
            {suggestion && (
                <div className="flex flex-col gap-2 rounded-md border border-accent/40 bg-accent/5 px-3 py-2" data-tvdb-suggestion>
                    <p className="break-words">
                        TheTVDB numbers season {suggestion.season} differently ({suggestion.tvdb} episodes; TMDB has{' '}
                        {suggestion.tmdb}). If this disc follows TheTVDB, switching matches it again in TheTVDB&apos;s
                        numbering.
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => setAsking({ kind: 'numbering', namespace: 'tvdb', retry: false })}
                            data-command="review.tvdb-switch"
                            className={`${BUTTON} border-accent bg-accent font-medium text-on-accent hover:opacity-90`}
                        >
                            Switch to TheTVDB numbering
                        </button>
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => dismiss.mutate()}
                            data-command="review.tvdb-dismiss"
                            className={`${BUTTON} border-line text-muted hover:bg-raised hover:text-ink`}
                        >
                            {dismiss.isPending ? 'Dismissing…' : 'Dismiss'}
                        </button>
                        <TvdbAttribution />
                    </div>
                </div>
            )}
            {roster.namespace_note && <p className="break-words text-warn">{roster.namespace_note}</p>}
            {heading && (
                <div className="flex flex-col gap-1.5">
                    <p className="font-medium break-words" id={`ordering-${jobId}`}>
                        {heading}
                    </p>
                    <div role="group" aria-labelledby={`ordering-${jobId}`} className="flex flex-wrap items-center gap-1.5">
                        {options.map((option) => {
                            const chosen = option.ordering === current;
                            const move = orderingMove(roster, option.ordering);
                            return (
                                <button
                                    key={option.ordering}
                                    type="button"
                                    aria-pressed={chosen}
                                    disabled={busy}
                                    onClick={() => pick(option.ordering)}
                                    data-command={`review.ordering.${option.ordering}`}
                                    title={
                                        move.kind === 'numbering' && move.retry
                                            ? `Match again in ${option.label}`
                                            : option.diverges
                                              ? `${option.label} renumbers some episodes on this disc`
                                              : option.label
                                    }
                                    className={`${BUTTON} ${
                                        chosen
                                            ? 'border-accent bg-accent/10 font-medium text-ink'
                                            : 'border-line text-muted hover:bg-raised hover:text-ink'
                                    }`}
                                >
                                    {option.label}
                                    {option.diverges && !chosen ? ' •' : ''}
                                </button>
                            );
                        })}
                        {options.some((o) => o.ordering === 'tvdb') && <TvdbAttribution />}
                    </div>
                    <p className="break-words text-muted">
                        {orderingNote(current, diverges)} Pick the one in use to match the disc again in it.
                    </p>
                </div>
            )}
            {failure && (
                <p role="alert" className="break-words text-bad">
                    {errorText(failure)}
                </p>
            )}
            {asking && (
                <ConfirmDialog
                    title={
                        asking.retry
                            ? 'Match this disc again?'
                            : asking.namespace === 'tvdb'
                              ? 'Switch to TheTVDB numbering?'
                              : 'Switch back to TMDB numbering?'
                    }
                    confirmLabel={asking.retry ? 'Match again' : 'Switch'}
                    busyLabel="Starting…"
                    busy={change.isPending}
                    onCancel={() => setAsking(null)}
                    onConfirm={() => change.mutate(asking)}
                >
                    <p>
                        {asking.retry
                            ? 'Engram downloads the episode references again and matches every track again, in the numbering this disc uses.'
                            : `Engram downloads the episode references in ${asking.namespace === 'tvdb' ? 'TheTVDB' : 'TMDB'}’s numbering and matches every track again. Nothing is ripped again, and later discs of this show start in this numbering.`}{' '}
                        The choices on this page are dropped.
                    </p>
                    <p className="mt-2">
                        The disc leaves review while it runs. If Engram is then sure of every track, it may be added to
                        the library without coming back here, as a new disc would.
                    </p>
                </ConfirmDialog>
            )}
        </div>
    );
}
