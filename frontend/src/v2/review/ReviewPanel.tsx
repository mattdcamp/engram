import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import {
    errorText,
    fileAsExtrasMutation,
    jobQuery,
    destinationsQuery,
    jobsKey,
    reripMutation,
    reviewBatchMutation,
    reviewPlanKey,
    reviewPlanQuery,
    reviewTitleMutation,
    rosterQuery,
    startRipMutation,
    titlesKey,
    titlesQuery,
    type DestinationDecision,
    type Job,
    type ReviewGroup,
    type ReviewPlan,
    type ReviewTrack,
} from '../api/queries';
import { acceptAiSuggestion, askAiAboutTrack } from '../api/ai';
import { cancelMutation } from '../api/dashboard';
import { configQuery } from '../api/settings';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { useCommands } from '../commands/useCommands';
import { jobName, plural } from '../format';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { ProgressBar } from '../ui/ProgressBar';
import { Spinner } from '../ui/Spinner';
import { parseDialogueCheck } from './dialogue';
import { DialogueCheck } from './DialogueCheck';
import { DiscFacts } from './DiscFacts';
import {
    alreadyThere,
    bestGuess,
    codeFor,
    decidedCode,
    isDecidable,
    isEpisode,
    isFeatureCandidate,
    movieFeature,
    movieLabel,
    tvAction,
    type Choices,
    DEFAULT_RESOLUTION,
    type Code,
    type Resolution,
    type Resolutions,
} from './decisions';
import { episodeHolders, heldByOthers } from './episodeCoverage';
import { useDiscNumbers } from '../api/discNumbering';
import { withDiscEpisode } from '../discNumbers';
import { episodeLabel, episodeOptions } from './episodeOptions';
import { SeasonEpisodes } from './SeasonEpisodes';
import { EpisodeOrdering } from './EpisodeOrdering';
import { IdentityStep } from './IdentityStep';
import { MovieConfirm } from './MovieConfirm';
import { fillInOrder } from './fillInOrder';
import { contestedEpisode, otherSource, startRematch, type Rematch } from './rematch';
import { aiBatchLine } from './aiBatch';
import { activityOf, aiSuggestionOf } from './aiFacts';
import { alsoCovers, coveredInLibrary } from './alsoCovers';
import { TrackAi } from './TrackAi';
import { progressText, seasonProgress } from './seasonProgress';
import { seasonChoices, seasonName } from './season';
import { SourceBadges } from './SourceBadges';
import { SubtitleUpload } from './SubtitleUpload';
import { TrackRow, type TrackControl } from './TrackRow';
import { AiIdentitySuggestion } from './AiIdentitySuggestion';
import { useTrackShortcuts } from './useTrackShortcuts';

/** AI providers that run on the user's own machine and need no key (as v1's `isLocalProvider`). */
const LOCAL_AI_PROVIDERS = ['ollama', 'lmstudio'];

/** Track states that have a file on disk to look at. */
const RIPPED = new Set(['review', 'matched', 'matching', 'completed']);

function Group({ group, children }: { group: ReviewGroup; children: ReactNode }) {
    return (
        <details open={!group.collapsed} className="group border-t border-line" data-group={group.key}>
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 select-none hover:bg-raised/50 [&::-webkit-details-marker]:hidden">
                <span className="font-semibold">{group.label}</span>
                <span className="text-sm text-muted">{group.summary}</span>
                <svg
                    viewBox="0 0 16 16"
                    className="ml-auto size-4 text-faint transition-transform group-open:rotate-180"
                    aria-hidden
                >
                    <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
            </summary>
            <ul className="divide-y divide-line border-t border-line">{children}</ul>
        </details>
    );
}

/**
 * Everything needed to decide one disc, inside its card in the review queue:
 * what it is, what needs attention, every track with the reason it is where
 * it is, and one primary action. When the disc leaves review, `onDone` runs
 * and the queue moves on.
 */
/** What happens to a discarded disc's ripped files, by the staging cleanup setting. */
function stagingAfterDiscard(config: { staging_cleanup_policy?: string; staging_cleanup_days?: number } | undefined): string {
    switch (config?.staging_cleanup_policy) {
        case 'on_completion':
            return 'Its ripped files are deleted from staging now.';
        case 'after_days':
            return `Its ripped files are deleted from staging after ${config.staging_cleanup_days ?? 'the set number of'} days.`;
        case 'on_success':
        case 'manual':
            return 'Its ripped files stay in staging until you delete them: staging is set to clear only after a disc is added to the library, or never.';
        default:
            return 'Its ripped files are deleted from staging when the cleanup setting says so.';
    }
}

export function ReviewPanel({ job, onDone }: { job: Job; onDone: () => void }) {
    const { data: plan, error } = useQuery(reviewPlanQuery(job.id));
    if (!plan) {
        return error ? (
            <p role="alert" className="border-t border-line px-3 py-3 text-sm break-words text-bad">
                Couldn&apos;t load this disc: {errorText(error)}
            </p>
        ) : (
            <div className="border-t border-line px-3 py-4">
                <ProgressBar value={null} label="Loading this disc" />
            </div>
        );
    }
    return <Panel key={job.id} job={job} plan={plan} onDone={onDone} />;
}

function Panel({ job, plan, onDone }: { job: Job; plan: ReviewPlan; onDone: () => void }) {
    const jobId = job.id;
    const path = { job_id: jobId };
    const queryClient = useQueryClient();
    const isTv = plan.content_type === 'tv';
    const reviewing = plan.job_state === 'review_needed';
    const action = plan.primary_action;

    const [choices, setChoices] = useState<Choices>(new Map());
    const [resolutions, setResolutions] = useState<Resolutions>(new Map());
    const [moviePick, setMoviePick] = useState<number | null>(null);
    const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
    const [season, setSeason] = useState<number | null>(null);
    const [identifying, setIdentifying] = useState(false);
    const [confirming, setConfirming] = useState(false);
    const [note, setNote] = useState<string | null>(null);

    const { data: roster } = useQuery({ ...rosterQuery(jobId, season), enabled: isTv });
    const episodes = roster?.available ? (roster.episodes ?? null) : null;
    // A disc on TheTVDB's numbering has codes the disc order doesn't describe.
    const discNumbers = useDiscNumbers(isTv && roster?.episode_source !== 'tvdb' ? roster?.show_id : null);
    const activeSeason = season ?? roster?.season_number ?? job.detected_season ?? null;

    const reviewTitle = useMutation(reviewTitleMutation());
    const reviewBatch = useMutation(reviewBatchMutation());
    const startRip = useMutation(startRipMutation());
    const rerip = useMutation(reripMutation());
    const fileAsExtras = useMutation(fileAsExtrasMutation());
    const discard = useMutation(cancelMutation());
    const [discarding, setDiscarding] = useState(false);
    const { data: config } = useQuery(configQuery());
    // The tracks' match records (which source each match came from), for switching a track's source.
    const { data: titleList } = useQuery({ ...titlesQuery(jobId), enabled: isTv });
    const titleOf = new Map((Array.isArray(titleList) ? titleList : []).map((t) => [t.id, t]));
    const [askingRematch, setAskingRematch] = useState(false);
    /**
     * Start a re-match, then wait for the plan to show the tracks working
     * before the card can be used again, so a disc mid re-match can't be
     * approved on the old answers. The new answers arrive live.
     */
    const rematch = useMutation({
        mutationFn: async (request: Rematch) => {
            const started = await startRematch(jobId, request);
            // Choices made for these tracks were about their old match.
            if (started.titleIds === 'all') {
                setChoices(new Map());
                setResolutions(new Map());
                setSelected(new Set());
            } else {
                const ids = new Set(started.titleIds);
                setChoices((prev) => new Map([...prev].filter(([id]) => !ids.has(id))));
                forget(started.titleIds);
            }
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: reviewPlanKey(jobId) }),
                queryClient.invalidateQueries({ queryKey: titlesKey(jobId) }),
                started.titleIds === 'all' ? queryClient.invalidateQueries({ queryKey: jobsKey() }) : null,
            ]);
            return started.note;
        },
        onSuccess: (started) => {
            setAskingRematch(false);
            setNote(started);
        },
        onError: () => setAskingRematch(false),
    });
    // Asking the AI about one track: which tracks are waiting on it, and why an ask made no suggestion.
    const [aiAsking, setAiAsking] = useState<ReadonlySet<number>>(new Set());
    const [aiFeedback, setAiFeedback] = useState<ReadonlyMap<number, string>>(new Map());
    // The tracks of the last "Ask the AI" on a selection, for its progress line.
    const [aiBatch, setAiBatch] = useState<readonly number[] | null>(null);
    // As v1: offered when AI episode matching is on and a provider can be called.
    const aiReady =
        !!config?.ai_episode_matching_enabled &&
        (LOCAL_AI_PROVIDERS.includes(config.ai_provider) || config.ai_api_key === '***');
    const askAiOne = async (track: ReviewTrack, force: boolean) => {
        const id = track.title_id;
        const say = (text: string | null) =>
            setAiFeedback((prev) => {
                const next = new Map(prev);
                if (text) next.set(id, text);
                else next.delete(id);
                return next;
            });
        // The AI matches within one season: a disc with none needs the season picked above (saved on the disc).
        const pickedSeason = job.detected_season == null ? season : null;
        if (job.detected_season == null && pickedSeason == null) {
            say('Choose the season first, then try again.');
            return;
        }
        say(null);
        setAiAsking((prev) => new Set(prev).add(id));
        const outcome = await askAiAboutTrack(jobId, id, { force, ...(pickedSeason != null ? { season: pickedSeason } : {}) });
        setAiAsking((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
        });
        say(outcome);
        void queryClient.invalidateQueries({ queryKey: titlesKey(jobId) });
        void queryClient.invalidateQueries({ queryKey: reviewPlanKey(jobId) });
    };
    /** Ask about every ticked track at once. The server runs them in turn; each row says where its own stands. */
    const askAiMany = (list: ReviewTrack[]) => {
        if (job.detected_season == null && season == null) {
            setNote('Choose the season first, then ask the AI.');
            return;
        }
        setNote(null);
        setAiBatch(list.map((t) => t.title_id));
        // Not forced: a track that already has a suggestion keeps it and is done at once.
        for (const track of list) void askAiOne(track, false);
    };
    const acceptAi = useMutation({
        mutationFn: async ({ track, code }: { track: ReviewTrack; code: string }) => {
            await acceptAiSuggestion(jobId, track.title_id, code);
            // The track now carries the AI's episode as its match.
            setChoices((prev) => new Map([...prev].filter(([id]) => id !== track.title_id)));
            forget([track.title_id]);
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: reviewPlanKey(jobId) }),
                queryClient.invalidateQueries({ queryKey: titlesKey(jobId) }),
            ]);
        },
    });
    const all = [reviewTitle, reviewBatch, startRip, rerip, fileAsExtras, discard, rematch, acceptAi];
    const busy = all.some((m) => m.isPending);
    const failure = all.find((m) => m.error)?.error;

    /** After the server accepted something: reload this disc, then move on or say what is left. */
    const settle = async (stillHere: string) => {
        setChoices(new Map());
        setResolutions(new Map());
        setSelected(new Set());
        setConfirming(false);
        setIdentifying(false);
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: reviewPlanKey(jobId) }),
            queryClient.invalidateQueries({ queryKey: titlesKey(jobId) }),
        ]);
        const fresh = await queryClient.fetchQuery({ ...jobQuery(jobId), staleTime: 0 });
        queryClient.setQueryData<Job[]>(jobsKey(), (jobs) => jobs?.map((j) => (j.id === jobId ? { ...j, ...fresh } : j)));
        if (fresh.state === 'review_needed') setNote(stillHere);
        else onDone();
    };
    const then = (stillHere: string) => ({ onSuccess: () => void settle(stillHere) });

    // What can be decided, and what is ticked for a bulk action.
    const decidable = isTv && reviewing ? plan.tracks.filter(isDecidable) : [];
    const decidableIds = new Set(decidable.map((t) => t.title_id));
    const picked = decidable.filter((t) => selected.has(t.title_id));
    // Several tracks asked about together: how far the AI has got through them.
    const aiBatchRunning = aiBatch != null && aiBatch.some((id) => aiAsking.has(id));
    const aiLine = isTv ? aiBatchLine(aiBatch, aiAsking, Array.isArray(titleList) ? titleList : []) : null;
    /** An answer about a copy in the library is for one episode: a new choice for the track drops it. */
    const forget = (ids: number[]) =>
        setResolutions((prev) => {
            if (!ids.some((id) => prev.has(id))) return prev;
            const next = new Map(prev);
            for (const id of ids) next.delete(id);
            return next;
        });
    const setCodes = (tracks: ReviewTrack[], code: (track: ReviewTrack) => Code | null) => {
        const next = tracks.flatMap((track) => {
            const value = code(track);
            return value ? [[track.title_id, value] as const] : [];
        });
        setChoices((prev) => new Map([...prev, ...next]));
        forget(next.map(([id]) => id));
    };

    const feature = !isTv && action.title_id != null ? movieFeature(plan, moviePick) : null;
    const warning = plan.blockers.find((b) => b.code === 'runtime_mismatch')?.text;

    // Where the choices as they stand would put each track, so a wrong folder or name shows before filing.
    const deciding: DestinationDecision[] = !reviewing
        ? []
        : isTv
          ? decidable.flatMap((track) => {
                const code = codeFor(track, choices);
                return code ? [{ title_id: track.title_id, episode_code: code }] : [];
            })
          : feature
            ? [{ title_id: feature.title_id }]
            : [];
    const {
        data: destinations,
        isPending: destinationsPending,
        isPlaceholderData: destinationsStale,
    } = useQuery({
        ...destinationsQuery(jobId, deciding),
        enabled: deciding.length > 0,
        placeholderData: keepPreviousData,
        // The server reads a few library copies per request: ask again until every comparison is in.
        refetchInterval: (query) =>
            query.state.data?.some((d) => d.comparison && !d.comparison.complete) ? 3000 : false,
    });
    const destinationOf = new Map((destinations ?? []).map((d) => [d.title_id, d]));
    // Still asking where the current choices would go: nothing is sent until the answer is in,
    // so an episode already in the library is settled on the page, not bounced back by the server.
    const checking = isTv && deciding.length > 0 && (destinationsPending || destinationsStale);
    // A track covering several episodes counts as there when any of them is (see `coveredInLibrary`).
    const { inLibrary, partly } = coveredInLibrary(
        new Map(destinationsStale ? [] : (destinations ?? []).map((d) => [d.title_id, !!d.exists])),
        decidable,
        choices,
        episodes,
    );
    /**
     * The library copy beside the rip, for a track that would land on it: a TV
     * track whose episode is already there, or the movie's feature. Informs the
     * Skip / Keep both / Replace choice; never makes it.
     */
    const comparisonOf = (track: ReviewTrack) => {
        if (destinationsStale) return undefined;
        const comparison = destinationOf.get(track.title_id)?.comparison ?? undefined;
        if (!comparison) return undefined;
        if (isTv) {
            return decidableIds.has(track.title_id) && alreadyThere(track, codeFor(track, choices), inLibrary)
                ? comparison
                : undefined;
        }
        return feature?.title_id === track.title_id ? comparison : undefined;
    };

    const tv = isTv ? tvAction(plan, choices, resolutions, inLibrary) : null;
    // Which tracks are set to each episode, for the pickers' "also #N" marks.
    const holders = episodeHolders(decidable, choices);
    // How far along the season is, with the choices as they stand.
    const progress =
        isTv && reviewing
            ? seasonProgress(
                  episodes,
                  activeSeason,
                  decidable.map((track) => decidedCode(track, choices, resolutions, inLibrary)),
              )
            : null;

    // The one thing to do next (two for a movie already in the library).
    const primary: Command[] = (() => {
        const make = (name: string, perform: () => void, enabled = true, id = 'review.primary'): Command => ({
            id,
            name,
            section: 'Review',
            enabled: enabled && !busy,
            busy,
            perform,
        });
        if (action.code === 'start_rip') {
            return [make(action.label, () => startRip.mutate({ path }, then('The rip has started.')))];
        }
        if (!reviewing) return [make(isTv && job.state === 'matching' ? 'Matching again…' : action.label, () => {}, false)];
        if (action.code === 'identify') return [make(action.label, () => setIdentifying(true))];
        if (action.code === 'file_movie') {
            return [make(feature ? movieLabel(plan, feature) : action.label, () => setConfirming(true), action.enabled && !!feature)];
        }
        if (action.code === 'resolve_conflict' && !isTv && feature) {
            const file = (resolution: Resolution) => () =>
                reviewTitle.mutate(
                    { path, body: { title_id: feature.title_id, conflict_resolution: resolution } },
                    then('Added. This disc still has tracks to decide.'),
                );
            return [
                make('Keep both', file('rename'), true, 'review.keep-both'),
                make('Replace the one in the library', file('overwrite'), true, 'review.replace'),
            ];
        }
        if (action.code === 'file_as_extras') {
            return [make(action.label, () => fileAsExtras.mutate({ path }, then('Added as extras.')), action.enabled)];
        }
        if (tv) {
            // A track still matching (after a re-match, say) holds the whole disc: say that, not what it would add.
            const working = plan.blockers.find((b) => b.code === 'in_progress');
            return [
                make(
                    working ? `Wait: ${working.text}` : checking && tv.enabled ? 'Checking the library…' : tv.label,
                    () =>
                        reviewBatch.mutate(
                            { path, body: { decisions: tv.decisions } },
                            then('Saved. Some tracks of this disc still need you.'),
                        ),
                    tv.enabled && !checking,
                ),
            ];
        }
        return [make(action.label, () => {}, false)];
    })();

    const bulk: Command[] =
        decidable.length === 0
            ? []
            : [
                  {
                      id: 'review.select-all',
                      name: 'Select all',
                      section: 'Review',
                      perform: () => setSelected(new Set(decidableIds)),
                  },
                  {
                      id: 'review.select-episodes',
                      name: 'Select episodes',
                      section: 'Review',
                      perform: () =>
                          setSelected(
                              new Set(
                                  decidable
                                      .filter((t) => isEpisode(codeFor(t, choices)) || (t.group === 'episodes' && codeFor(t, choices) == null))
                                      .map((t) => t.title_id),
                              ),
                          ),
                  },
                  {
                      id: 'review.select-extras',
                      name: 'Select extras',
                      section: 'Review',
                      perform: () =>
                          setSelected(
                              new Set(
                                  decidable
                                      .filter((t) => codeFor(t, choices) === 'extra' || (t.group === 'extras' && codeFor(t, choices) == null))
                                      .map((t) => t.title_id),
                              ),
                          ),
                  },
                  {
                      id: 'review.select-none',
                      name: 'Clear selection',
                      section: 'Review',
                      enabled: picked.length > 0,
                      perform: () => setSelected(new Set()),
                  },
              ];
    // Carry on from the last disc: the ticked tracks, in disc order, get the season's next free episodes.
    const pickedIds = new Set(picked.map((t) => t.title_id));
    const inOrder = fillInOrder(
        episodes,
        picked,
        decidable.filter((t) => !pickedIds.has(t.title_id)).map((t) => codeFor(t, choices)),
    );
    const firstInOrder = inOrder.values().next().value;
    const onPicked: Command[] =
        picked.length === 0
            ? []
            : [
                  {
                      id: 'review.fill-in-order',
                      name: firstInOrder ? `Fill in order from ${firstInOrder}` : 'Fill in order',
                      section: 'Review',
                      keywords: 'carry on next episodes sequence consecutive',
                      enabled: inOrder.size > 0,
                      perform: () => setCodes(picked, (track) => inOrder.get(track.title_id) ?? null),
                  },
                  {
                      id: 'review.use-guess',
                      name: 'Use the best guess',
                      section: 'Review',
                      enabled: picked.some((t) => bestGuess(t) != null),
                      perform: () => setCodes(picked, bestGuess),
                  },
                  {
                      id: 'review.make-extras',
                      name: 'Make extras',
                      section: 'Review',
                      perform: () => setCodes(picked, () => 'extra'),
                  },
                  {
                      id: 'review.discard',
                      name: 'Discard',
                      section: 'Review',
                      perform: () => setCodes(picked, () => 'skip'),
                  },
                  {
                      id: 'review.ask-ai',
                      name: 'Ask the AI',
                      section: 'Review',
                      enabled: !busy && aiReady && !aiBatchRunning,
                      busy: aiBatchRunning,
                      perform: () => askAiMany(picked),
                  },
                  {
                      id: 'review.rematch-selected',
                      name: 'Re-match',
                      section: 'Review',
                      keywords: 'match again redo',
                      enabled: !busy,
                      busy: rematch.isPending,
                      perform: () => rematch.mutate({ kind: 'tracks', tracks: picked }),
                  },
              ];
    /** Every track matched again, as a new disc would be: the disc leaves review while it runs. */
    const rematchAll: Command = {
        id: 'review.rematch-all',
        name: 'Re-match all tracks',
        section: 'Review',
        keywords: 'match again redo every',
        enabled: isTv && reviewing && !busy,
        busy: rematch.isPending,
        perform: () => setAskingRematch(true),
    };
    const identify: Command = {
        id: 'review.identify',
        name: 'Change what this disc is',
        section: 'Review',
        enabled: reviewing && !identifying && action.code !== 'identify',
        perform: () => setIdentifying(true),
    };
    /** Drops the whole disc: nothing goes to the library and it leaves the queue. */
    const discardDisc: Command = {
        id: 'review.discard-disc',
        name: 'Discard this disc',
        section: 'Review',
        enabled: reviewing && !busy,
        busy: discard.isPending,
        perform: () => setDiscarding(true),
    };
    useCommands([...primary, ...bulk, ...onPicked, identify, rematchAll, discardDisc]);
    // Keyboard: the same choices as the track's own controls, and the main button as a click would run it.
    useTrackShortcuts({
        jobId,
        tracks: busy ? [] : decidable,
        primary,
        onTick: (track) =>
            setSelected((prev) => {
                const next = new Set(prev);
                if (!next.delete(track.title_id)) next.add(track.title_id);
                return next;
            }),
        onCode: (track, code) => setCodes([track], () => code),
        onGuess: (track) => setCodes([track], bestGuess),
    });

    const control = (track: ReviewTrack): TrackControl => {
        if (!reviewing) return { kind: 'none' };
        if (action.code === 'file_movie' && feature && isFeatureCandidate(track)) {
            return { kind: 'movie', chosen: track.title_id === feature.title_id, onChoose: () => setMoviePick(track.title_id) };
        }
        if (decidableIds.has(track.title_id)) {
            const code = codeFor(track, choices);
            return {
                kind: 'episode',
                code,
                options: episodeOptions(episodes, activeSeason, [code, track.matched_episode], heldByOthers(holders, track), discNumbers),
                conflict: !!tv?.conflicts.has(track.title_id),
                onChange: (next: Code) => {
                    setChoices((prev) => new Map(prev).set(track.title_id, next));
                    forget([track.title_id]);
                },
                alsoCovers: alsoCovers(code, episodes),
            };
        }
        return { kind: 'none' };
    };

    const trackActions = (track: ReviewTrack): Command[] => {
        if (!reviewing) return [];
        const commands: Command[] = [];
        if (track.suggested_action === 'rerip' && track.reason.evidence.rerip_possible !== false) {
            commands.push({
                id: `review.rerip.${track.title_id}`,
                name: 'Rip this track again',
                enabled: !busy,
                perform: () =>
                    rerip.mutate(
                        { path: { job_id: jobId, title_id: track.title_id } },
                        then(`Ripping track #${track.title_index} again. Keep the disc in the drive.`),
                    ),
            });
        }
        // Its episode is already in the library: skipped unless another answer is picked here, and sent with the rest.
        if (isTv && decidableIds.has(track.title_id) && alreadyThere(track, codeFor(track, choices), inLibrary)) {
            const chosen = resolutions.get(track.title_id) ?? DEFAULT_RESOLUTION;
            const choose = (resolution: Resolution, name: string): Command => ({
                id: `review.${resolution}.${track.title_id}`,
                name: chosen === resolution ? `${name} (chosen)` : name,
                perform: () => setResolutions((prev) => new Map(prev).set(track.title_id, resolution)),
            });
            // A double episode with one of its episodes filed alone elsewhere has nothing at its own place to replace.
            commands.push(choose('skip', 'Skip'), choose('rename', 'Keep both'), ...(partly.has(track.title_id) ? [] : [choose('overwrite', 'Replace')]));
        }
        // Match a TV track again: closely, from the other source, or with every track on its contested episode.
        if (isTv && decidableIds.has(track.title_id) && track.suggested_action !== 'rerip') {
            const contested = tv?.conflicts.has(track.title_id) ? contestedEpisode(track, decidable, choices) : null;
            if (contested) {
                commands.push({
                    id: `review.rematch-conflict.${track.title_id}`,
                    name: `Re-match the tracks on ${contested}`,
                    enabled: !busy,
                    perform: () => rematch.mutate({ kind: 'conflict', episode: contested, tracks: decidable }),
                });
            }
            if (aiReady) {
                const asked = !!aiSuggestionOf(titleOf.get(track.title_id));
                const working = aiAsking.has(track.title_id) || activityOf(titleOf.get(track.title_id))?.source === 'ai_check';
                commands.push({
                    id: `review.ask-ai.${track.title_id}`,
                    // Again: with the current AI settings, replacing the saved suggestion if it finds one.
                    name: asked ? 'Try AI again' : 'Try AI match',
                    enabled: !busy && !working,
                    busy: working,
                    perform: () => void askAiOne(track, asked),
                });
            }
            commands.push({
                id: `review.rematch.${track.title_id}`,
                name: 'Re-match',
                enabled: !busy,
                perform: () => rematch.mutate({ kind: 'track', track, source: 'engram', deep: true }),
            });
            const source = otherSource(titleOf.get(track.title_id));
            if (source) {
                commands.push({
                    id: `review.use-${source}.${track.title_id}`,
                    name: source === 'discdb' ? "Use TheDiscDB's match" : "Use Engram's match",
                    enabled: !busy,
                    perform: () => rematch.mutate({ kind: 'track', track, source, deep: false }),
                });
            }
        }
        return commands;
    };

    const dialogue = parseDialogueCheck(job.dialogue_check_json);
    const tracks = new Map(plan.tracks.map((t) => [t.title_id, t]));
    const askSeason = isTv && reviewing && (plan.blockers.some((b) => b.code === 'season_unknown') || job.detected_season == null);
    const seasons = seasonChoices(Math.max(roster?.season_count ?? 0, 12));

    return (
        <div className="flex flex-col" data-panel={jobId}>
            <DiscFacts job={job} />
            {(plan.identity_sources ?? []).length > 0 && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line px-3 py-2" data-identity-sources>
                    <span className="text-sm text-muted">What it is, by</span>
                    <SourceBadges sources={plan.identity_sources} label="Where the disc's identity came from" />
                </div>
            )}
            {/* The identity step shows the AI's pick among its own suggestions. */}
            {reviewing && !identifying && action.code !== 'identify' && (
                <div className="border-t border-line px-3 py-2 empty:hidden">
                    <AiIdentitySuggestion
                        job={job}
                        where="review"
                        onUsed={() => void settle('Saved. Engram is looking at the disc again.')}
                    />
                </div>
            )}
            {(plan.review_reason || plan.blockers.length > 0 || identify.enabled || (isTv && reviewing) || dialogue) && (
                <div className="flex flex-col gap-2 border-t border-line px-3 py-2">
                    {plan.review_reason && plan.review_reason !== dialogue?.sentence && (
                        <p className="text-sm break-words text-muted">{plan.review_reason}</p>
                    )}
                    {reviewing && (
                        <DialogueCheck
                            job={job}
                            onSwitched={() => void settle('Switched. Engram is looking at the disc again.')}
                        />
                    )}
                    {plan.blockers.length > 0 && (
                        <ul className="flex flex-col gap-2" aria-label="What needs attention">
                            {plan.blockers.map((blocker) => (
                                <li
                                    key={blocker.code}
                                    data-blocker={blocker.code}
                                    className={`rounded-md border px-3 py-1.5 text-sm break-words ${
                                        blocker.code === 'runtime_mismatch' || blocker.code === 'rip_failed'
                                            ? 'border-warn/40 bg-warn/5 text-warn'
                                            : 'border-line bg-raised/50 text-ink'
                                    }`}
                                >
                                    {blocker.text}
                                </li>
                            ))}
                        </ul>
                    )}
                    {(identify.enabled || (isTv && reviewing)) && (
                        <div className="-ml-3 flex flex-wrap">
                            {identify.enabled && <CommandButton command={identify} look="plain" />}
                            {isTv && reviewing && <CommandButton command={rematchAll} look="plain" />}
                        </div>
                    )}
                </div>
            )}
            {isTv && (job.state === 'matching' || plan.job_state === 'matching') && (
                <p role="status" className="border-t border-line px-3 py-2 text-sm break-words text-muted" data-rematching>
                    Engram is matching this disc&apos;s tracks again. The tracks update here as answers come in; the
                    disc can be approved once it is back in review.
                </p>
            )}

            {(identifying || (reviewing && action.code === 'identify')) && (
                <div className="border-t border-line px-3 py-3" data-identity>
                    <IdentityStep job={job} onDone={() => void settle('Saved. Engram is looking at the disc again.')} />
                    {identifying && action.code !== 'identify' && (
                        <button
                            type="button"
                            onClick={() => setIdentifying(false)}
                            className="mt-2 text-sm text-muted hover:text-ink"
                        >
                            Leave it as it is
                        </button>
                    )}
                </div>
            )}

            {askSeason && (
                <label className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2 text-sm">
                    <span className="font-medium">Season</span>
                    <select
                        value={season ?? ''}
                        onChange={(e) => setSeason(e.target.value ? Number(e.target.value) : null)}
                        className="rounded-md border border-line bg-raised px-2.5 py-1.5 text-base sm:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                        <option value="">{job.detected_season != null ? seasonName(job.detected_season) : 'Choose…'}</option>
                        {seasons.map((n) => (
                            <option key={n} value={n}>
                                {seasonName(n)}
                            </option>
                        ))}
                    </select>
                    <span className="text-muted">The episode lists below follow this season.</span>
                </label>
            )}
            {progress && activeSeason != null && (
                <div className="border-t border-line px-3 py-2 text-sm break-words text-muted" data-season-progress>
                    {progressText(progress, activeSeason).map((line, i) => (
                        <p key={line} className={i === 0 ? 'text-ink' : line.includes('added again') ? 'text-warn' : undefined}>
                            {line}
                        </p>
                    ))}
                </div>
            )}
            {progress && episodes && (
                <SeasonEpisodes episodes={episodes} tracks={plan.tracks} choices={choices} discNumbers={discNumbers} />
            )}
            {isTv && reviewing && roster && !roster.available && (
                <p className="border-t border-line px-3 py-2 text-sm break-words text-muted">
                    Episode names aren&apos;t available{roster.reason ? ` (${roster.reason})` : ''}. Numbered episodes are
                    offered instead.
                </p>
            )}
            {isTv && reviewing && roster?.available && (
                <EpisodeOrdering
                    jobId={jobId}
                    roster={roster}
                    onRematching={() => {
                        setChoices(new Map());
                        setResolutions(new Map());
                        setSelected(new Set());
                        setNote('Matching every track again.');
                    }}
                />
            )}
            {isTv && reviewing && roster?.available && (
                <SubtitleUpload
                    jobId={jobId}
                    roster={roster}
                    canRematch={!!rematchAll.enabled}
                    onRematch={() => setAskingRematch(true)}
                />
            )}

            {bulk.length > 0 && (
                <div
                    role="toolbar"
                    aria-label="Select tracks"
                    className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-1.5"
                >
                    {bulk.slice(0, 3).map((command) => (
                        <CommandButton key={command.id} command={command} look="plain" className="!border-line" />
                    ))}
                    {picked.length > 0 && (
                        <>
                            <span className="ml-auto text-sm text-muted">{plural(picked.length, 'track')} selected:</span>
                            {onPicked.map((command) => (
                                <CommandButton
                                    key={command.id}
                                    command={command}
                                    look={command.id === 'review.discard' ? 'danger' : 'quiet'}
                                />
                            ))}
                            <CommandButton command={bulk[3]} look="plain" />
                        </>
                    )}
                </div>
            )}

            {aiLine && (
                <p
                    role="status"
                    data-ai-batch={aiLine.running ? 'running' : 'done'}
                    className="flex items-center gap-1.5 border-t border-line px-3 py-1.5 text-sm text-muted tabular-nums"
                >
                    {aiLine.running && <Spinner />}
                    {aiLine.text}
                </p>
            )}

            {plan.groups.map((group) => {
                const members = group.title_ids.map((id) => tracks.get(id)).filter((t): t is ReviewTrack => !!t);
                if (members.length === 0) return null;
                return (
                    <Group key={group.key} group={group}>
                        {members.map((track) => {
                            const trackControl = control(track);
                            const matched =
                                trackControl.kind !== 'episode' && isEpisode(track.matched_episode)
                                    ? withDiscEpisode(episodeLabel(track.matched_episode, episodes), track.matched_episode, discNumbers)
                                    : null;
                            return (
                                <TrackRow
                                    key={track.title_id}
                                    track={track}
                                    episode={matched}
                                    control={trackControl}
                                    actions={trackActions(track)}
                                    destination={destinationOf.get(track.title_id)}
                                    comparison={comparisonOf(track)}
                                    ai={
                                        isTv ? (
                                            <TrackAi
                                                title={titleOf.get(track.title_id)}
                                                trackLabel={`Track #${track.title_index}`}
                                                season={activeSeason}
                                                code={codeFor(track, choices)}
                                                feedback={aiFeedback.get(track.title_id)}
                                                asking={aiAsking.has(track.title_id)}
                                                canAccept={
                                                    reviewing &&
                                                    decidableIds.has(track.title_id) &&
                                                    !busy &&
                                                    !aiAsking.has(track.title_id) &&
                                                    activityOf(titleOf.get(track.title_id))?.source !== 'ai_check'
                                                }
                                                onAccept={(code) => acceptAi.mutate({ track, code })}
                                            />
                                        ) : undefined
                                    }
                                    previewJobId={RIPPED.has(track.state) ? jobId : undefined}
                                    selection={
                                        decidableIds.has(track.title_id)
                                            ? {
                                                  selected: selected.has(track.title_id),
                                                  onToggle: () =>
                                                      setSelected((prev) => {
                                                          const next = new Set(prev);
                                                          if (!next.delete(track.title_id)) next.add(track.title_id);
                                                          return next;
                                                      }),
                                              }
                                            : undefined
                                    }
                                />
                            );
                        })}
                    </Group>
                );
            })}

            <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-x-3 gap-y-2 rounded-b-lg border-t border-line bg-surface/95 px-3 py-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur">
                {failure ? (
                    <p role="alert" className="min-w-0 flex-1 basis-48 text-sm break-words text-bad">
                        {errorText(failure)}
                    </p>
                ) : (
                    note && (
                        <p role="status" className="min-w-0 flex-1 basis-48 text-sm break-words text-muted">
                            {note}
                        </p>
                    )
                )}
                {reviewing && <CommandButton command={discardDisc} look="plain" className="text-bad" />}
                {primary.map((command, index) => (
                    <CommandButton
                        key={command.id}
                        command={command}
                        look={index === primary.length - 1 ? 'primary' : 'quiet'}
                        className="max-w-full text-left break-words whitespace-normal"
                    />
                ))}
            </div>

            {discarding && (
                <ConfirmDialog
                    title="Discard this disc?"
                    confirmLabel="Discard disc"
                    busyLabel="Discarding…"
                    busy={discard.isPending}
                    danger
                    onCancel={() => setDiscarding(false)}
                    onConfirm={() =>
                        discard.mutate(
                            { path: { job_id: jobId } },
                            {
                                onSuccess: () => {
                                    setDiscarding(false);
                                    void settle('Discarded.');
                                },
                                onError: () => setDiscarding(false),
                            },
                        )
                    }
                >
                    <p>
                        {jobName(job)}: nothing from this disc goes to the library. It leaves the review queue and is
                        kept in History as cancelled.
                    </p>
                    <p className="mt-2">{stagingAfterDiscard(config)}</p>
                </ConfirmDialog>
            )}

            {askingRematch && (
                <ConfirmDialog
                    title="Re-match every track?"
                    confirmLabel="Re-match all"
                    busyLabel="Starting…"
                    busy={rematch.isPending}
                    onCancel={() => setAskingRematch(false)}
                    onConfirm={() => rematch.mutate({ kind: 'disc' })}
                >
                    <p>
                        {jobName(job)}: Engram matches every track again, as it would a new disc. The choices on this
                        page are dropped.
                    </p>
                    <p className="mt-2">
                        The disc leaves review while it runs. If Engram is then sure of every track, it may be added to
                        the library without coming back here, as a new disc would.
                    </p>
                </ConfirmDialog>
            )}

            {confirming && feature && (
                <MovieConfirm
                    title={movieLabel(plan, feature)}
                    warning={warning}
                    keepsExtras={action.keeps_extras}
                    deletesRips={action.deletes_rips}
                    comparison={comparisonOf(feature)}
                    busy={reviewTitle.isPending}
                    onCancel={() => setConfirming(false)}
                    onConfirm={(edition) =>
                        reviewTitle.mutate(
                            { path, body: { title_id: feature.title_id, edition: edition || null } },
                            { ...then('Added. This disc still has tracks to decide.'), onError: () => setConfirming(false) },
                        )
                    }
                />
            )}
        </div>
    );
}
