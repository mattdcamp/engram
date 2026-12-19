import { useEffect, useState } from 'react';
import type { Title } from '../api/queries';
import { Spinner } from '../ui/Spinner';
import { activityOf, activityText, aiCode, aiEpisodes, aiSuggestionOf, isWorking, pad, type Activity } from './aiFacts';

/** Counts on from the server's elapsed time with the browser's clock; keyed by phase, so a new phase starts again. */
function Ticking({ activity }: { activity: Activity }) {
    const [elapsed, setElapsed] = useState(activity.phase_elapsed_seconds);
    useEffect(() => {
        const startedAt = Date.now() - activity.phase_elapsed_seconds * 1000;
        const id = setInterval(() => setElapsed((Date.now() - startedAt) / 1000), 1000);
        return () => clearInterval(id);
        // Only the first report of a phase sets its start.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <>{activityText(activity, elapsed)}</>;
}

/**
 * What the AI is doing with a track and what it said: live activity, its
 * suggestion with the quotes it gave (each checked against the dialogue), a
 * one-tap accept, and why an ask ended without a suggestion.
 */
export function TrackAi({
    title,
    trackLabel,
    season,
    code,
    feedback,
    asking,
    canAccept,
    onAccept,
}: {
    title: Pick<Title, 'activity' | 'match_details'> | undefined;
    /** "Track #3", for the accept button's accessible name. */
    trackLabel: string;
    /** The season the disc's episodes are in, to name the AI's pick. */
    season: number | null;
    /** The track's episode as it stands on the page. */
    code: string | null;
    /** Why the last ask made no suggestion, if it did not. */
    feedback?: string | null;
    /** This page asked the AI about the track and has no answer yet: shown until the server reports a step. */
    asking?: boolean;
    canAccept: boolean;
    onAccept: (code: string) => void;
}) {
    const activity = activityOf(title);
    const suggestion = aiSuggestionOf(title);
    if (!activity && !suggestion && !feedback && !asking) return null;
    const picked = suggestion ? aiCode(season, suggestion) : null;
    const covered = suggestion ? aiEpisodes(suggestion) : [];
    const backed = suggestion?.evidence?.some((e) => e.verified && covered.includes(e.episode));
    return (
        <div className="mt-1 flex flex-col gap-1 text-sm">
            {activity && (
                <p
                    className={`flex items-center gap-1.5 ${isWorking(activity) ? 'text-accent' : 'text-muted'}`}
                    data-activity={activity.phase}
                    data-activity-source={activity.source}
                    role="status"
                >
                    {/* A track waiting its turn is not being worked on: no spinner. */}
                    {isWorking(activity) && <Spinner />}
                    <span className="tabular-nums">
                        <Ticking key={activity.phase} activity={activity} />
                    </span>
                </p>
            )}
            {!activity && asking && (
                <p className="flex items-center gap-1.5 text-muted" data-activity="starting" role="status">
                    <Spinner />
                    Starting
                </p>
            )}
            {suggestion && (
                <div className="flex flex-col gap-1 rounded-md border border-accent/40 bg-accent/5 px-2.5 py-1.5" data-ai-suggestion>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="rounded-sm border border-accent/50 px-1 text-xs font-medium text-accent">AI</span>
                        <span className="font-medium">
                            Suggests{' '}
                            {picked ??
                                (suggestion.through != null
                                    ? `episodes ${suggestion.episode} to ${suggestion.through}`
                                    : `episode ${suggestion.episode}`)}
                            {suggestion.confidence != null && (
                                <span className="font-normal text-muted"> · {Math.round(suggestion.confidence * 100)}%</span>
                            )}
                        </span>
                        {picked && picked === code ? (
                            <span className="ml-auto text-xs text-good">In use</span>
                        ) : (
                            picked && (
                                <button
                                    type="button"
                                    disabled={!canAccept}
                                    onClick={() => onAccept(picked)}
                                    data-command="review.accept-ai"
                                    aria-label={`Accept AI suggestion for ${trackLabel}`}
                                    className="ml-auto rounded-md border border-accent bg-accent px-2.5 py-1 text-xs font-medium text-on-accent hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                    Accept AI suggestion
                                </button>
                            )
                        )}
                    </div>
                    {suggestion.through != null && (
                        <p className="text-muted" data-ai-run>
                            One track holding {covered.length} episodes in a row.
                        </p>
                    )}
                    {suggestion.reasoning && <p className="break-words text-muted">{suggestion.reasoning}</p>}
                    {suggestion.evidence && suggestion.evidence.length > 0 && (
                        <ul className="flex flex-col gap-0.5" aria-label="The AI's quotes">
                            {suggestion.evidence.map((item, i) => (
                                <li
                                    key={i}
                                    data-verified={item.verified}
                                    className={`break-words ${item.verified ? 'text-muted' : 'text-bad'}`}
                                >
                                    <span aria-hidden>{item.verified ? '✓' : '✗'} </span>
                                    <span className="sr-only">{item.verified ? 'Found in the dialogue: ' : 'Not in the dialogue: '}</span>
                                    “{item.quote}” → E{pad(item.episode)}
                                </li>
                            ))}
                        </ul>
                    )}
                    {suggestion.evidence && !backed && (
                        <p className="text-bad">None of the AI&apos;s quotes for this episode are in the dialogue. Check it yourself.</p>
                    )}
                    {suggestion.model && <p className="text-xs break-all text-faint">Model: {suggestion.model}</p>}
                </div>
            )}
            {feedback && <p className="break-words text-warn">{feedback}</p>}
        </div>
    );
}
