import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId } from 'react';
import { reIdentifyMutation } from '../api/identity';
import { errorText, jobIdOfKey, jobsKey, type Job } from '../api/queries';
import { aiSuggestionFor, suggestionEffect } from './aiIdentity';
import { describeAi } from './identity';

/**
 * What the AI thinks the disc is ("Firefly (2002), season 1 · TV show"), with
 * "Use suggestion", which identifies the disc again through the same answer
 * the identity step sends. Shown on the disc's card on Home and on its review
 * page, only while the suggestion is ready, differs from the disc's identity,
 * and the server takes an identity answer. Says what using it does.
 */
export function AiIdentitySuggestion({
    job,
    where,
    onUsed,
}: {
    job: Job;
    /** On Home's disc card, or on the review page (where choices on the page are dropped). */
    where: 'card' | 'review';
    /** The server took the answer: the disc is being identified again. */
    onUsed: () => void;
}) {
    const queryClient = useQueryClient();
    const effectId = useId();
    const use = useMutation({
        ...reIdentifyMutation(),
        onSuccess: () => {
            void queryClient.invalidateQueries({ predicate: (q) => jobIdOfKey(q.queryKey) === job.id });
            void queryClient.invalidateQueries({ queryKey: jobsKey() });
            onUsed();
        },
    });
    const ai = aiSuggestionFor(job);
    if (!ai) return null;

    const apply = () =>
        use.mutate({
            path: { job_id: job.id },
            body: {
                title: ai.name,
                content_type: ai.content_type,
                tmdb_id: ai.tmdb_id,
                // A null season leaves the disc's as it is; a movie has none.
                season: ai.content_type === 'tv' ? (ai.season ?? null) : null,
            },
        });

    return (
        <div
            className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-accent/50 bg-accent/5 px-3 py-2"
            data-testid="ai-identity-suggestion"
        >
            <div className="min-w-0 flex-1 basis-56 text-sm break-words">
                <p>
                    <span className="font-medium">AI suggests</span> {describeAi(ai)}
                </p>
                {ai.reason && <p className="mt-0.5 text-muted">{ai.reason}</p>}
                <p id={effectId} className="mt-0.5 text-muted">
                    {suggestionEffect(job.state, where)}
                </p>
                {use.error && (
                    <p role="alert" className="mt-0.5 text-bad">
                        Couldn&apos;t use it: {errorText(use.error)}
                    </p>
                )}
            </div>
            <button
                type="button"
                onClick={apply}
                disabled={use.isPending}
                aria-describedby={effectId}
                className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-on-accent hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                data-testid="ai-identity-use"
            >
                {use.isPending ? 'Identifying…' : 'Use suggestion'}
            </button>
        </div>
    );
}
