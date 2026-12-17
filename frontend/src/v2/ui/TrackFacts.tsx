import { useQuery } from '@tanstack/react-query';
import { titlesQuery, type Title } from '../api/queries';
import { inLibrary } from '../dashboard/discPhase';
import { plural } from '../format';
import { languageName, priorRipNote, type PriorRipNote } from './priorRips';

const PRIOR_TONE: Record<PriorRipNote['tone'], string> = { library: 'text-good', failed: 'text-bad', other: 'text-muted' };

const BOX = 'rounded-sm border border-line px-1 text-xs font-medium';

/**
 * The facts that tell one track from another, beyond its length and size: a box
 * per audio language, which language version of the film it is, and, while the
 * track is still to be decided, its chapter count, the playlist it comes from
 * and what became of it the earlier times this disc was ripped.
 *
 * Draws nothing when there is nothing to say, and stays one short line (two
 * with earlier rips) so a row doesn't grow tall on a phone.
 */
export function TrackFacts({ title, full }: { title: Title; full?: boolean }) {
    const state = title.state ?? 'pending';
    // Before the rip a track is only "Title 3" and a length, so say what sets it apart.
    // Once ripped, its name and match take over (unless the caller asks for all of it).
    const showAll = full ?? (state === 'pending' || state === 'skipped');
    const languages = title.audio_languages ?? [];
    const role = title.version_role;
    const chapters = showAll && title.chapter_count > 0 ? plural(title.chapter_count, 'chapter') : null;
    const source = showAll ? title.source_filename : null;
    // The dashboard already says "Already in the library, added by job N" for a track skipped for that.
    const prior = showAll && !inLibrary(title) ? priorRipNote(title.ripped_before) : null;
    const line = languages.length > 0 || role != null || chapters || source;
    if (!line && !prior) return null;

    return (
        <div className="mt-0.5 min-w-0" data-testid={`track-facts-${title.id}`}>
            {line && (
                <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted tabular-nums">
                    {languages.length > 0 && (
                        <span
                            className="inline-flex gap-1"
                            data-testid={`track-languages-${title.id}`}
                            title={`Audio: ${languages.map(languageName).join(', ')}`}
                        >
                            <span className="sr-only">Audio: {languages.map(languageName).join(', ')}</span>
                            {languages.map((code, i) => (
                                <span key={`${code}-${i}`} aria-hidden="true" className={`${BOX} text-muted`}>
                                    {code.toUpperCase()}
                                </span>
                            ))}
                        </span>
                    )}
                    {role === 'original' && (
                        <span
                            className={`${BOX} border-good/40 text-good`}
                            data-testid={`track-version-${title.id}`}
                            data-role="original"
                            title="The other versions of this film on the disc swap in their own clips for scenes with on-screen text; this one does not."
                        >
                            Likely original
                        </span>
                    )}
                    {role === 'probable_original' && (
                        <span
                            className={`${BOX} text-muted`}
                            data-testid={`track-version-${title.id}`}
                            data-role="probable_original"
                            title="A guess: the versions of this film on the disc differ only in their opening clip, and the original is usually the lowest-numbered playlist. Check the opening text before relying on it."
                        >
                            Probably original
                        </span>
                    )}
                    {role === 'alternate' && (
                        <span
                            className={`${BOX} text-muted`}
                            data-testid={`track-version-${title.id}`}
                            data-role="alternate"
                            title={`Alternate version${title.alternate_of != null ? ` of title ${title.alternate_of}` : ''}, likely localized: the same film with the scenes that carry on-screen text swapped.`}
                        >
                            Alt version
                        </span>
                    )}
                    {chapters && <span data-testid={`track-chapters-${title.id}`}>{chapters}</span>}
                    {source && (
                        <span className="max-w-[14rem] truncate font-mono" data-testid={`track-source-${title.id}`} title={source}>
                            {source}
                        </span>
                    )}
                </p>
            )}
            {prior && (
                <p
                    className={`truncate text-xs ${PRIOR_TONE[prior.tone]}`}
                    data-testid={`track-before-${title.id}`}
                    data-tone={prior.tone}
                    title={prior.detail}
                >
                    <span className="text-faint">Earlier rips: </span>
                    {prior.text}
                </p>
            )}
        </div>
    );
}

/**
 * The same facts for a review row, which only knows the track's id: read from
 * the disc's track list (one shared request per disc, already cached when the
 * dashboard has it).
 */
export function ReviewTrackFacts({ jobId, titleId }: { jobId: number; titleId: number }) {
    const { data } = useQuery({ ...titlesQuery(jobId), staleTime: 30_000 });
    const title = Array.isArray(data) ? data.find((t) => t.id === titleId) : undefined;
    return title ? <TrackFacts title={title} full /> : null;
}
