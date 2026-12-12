import { useMutation } from '@tanstack/react-query';
import { reIdentifyMutation } from '../api/identity';
import { errorText, type Job } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { parseDialogueCheck, type DialogueMovie } from './dialogue';

const titled = (movie: DialogueMovie) => `${movie.name}${movie.year ? ` (${movie.year})` : ''}`;

/**
 * The dialogue check on a movie's review card. When the dialogue points at a
 * different movie, it says why in one sentence, quotes a little of what was
 * heard, and offers the switch as one button. When it fits, one quiet line.
 */
export function DialogueCheck({ job, onSwitched }: { job: Job; onSwitched: () => void }) {
    const result = parseDialogueCheck(job.dialogue_check_json);
    const reIdentify = useMutation(reIdentifyMutation());
    if (!result || result.verdict === 'unsure') return null;
    if (result.verdict === 'agrees') {
        return result.sentence ? (
            <p className="text-sm break-words text-good" data-dialogue="agrees">
                {result.sentence}
            </p>
        ) : null;
    }
    const suggested = result.suggested;
    const change: Command | null = suggested
        ? {
              id: 'review.dialogue-switch',
              name: `Switch to ${titled(suggested)}`,
              enabled: !reIdentify.isPending,
              busy: reIdentify.isPending,
              perform: () =>
                  reIdentify.mutate(
                      {
                          path: { job_id: job.id },
                          body: { title: suggested.name, content_type: 'movie', tmdb_id: suggested.tmdb_id, season: null },
                      },
                      { onSuccess: onSwitched },
                  ),
          }
        : null;
    return (
        <div className="rounded-md bg-warn/10 px-3 py-1.5 text-sm border border-warn/40" data-dialogue="disagrees">
            <p className="font-medium break-words text-warn">
                {result.sentence ?? 'The dialogue does not sound like this movie.'}
            </p>
            {result.excerpt && (
                <p className="mt-1.5 break-words text-muted">
                    Heard: <q>{result.excerpt}</q>
                </p>
            )}
            {change && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                    <CommandButton command={change} look="primary" className="!py-1.5" />
                    <span className="text-muted">or file it as it is with the button below.</span>
                </div>
            )}
            {reIdentify.error && (
                <p role="alert" className="mt-2 break-words text-bad">
                    {errorText(reIdentify.error)}
                </p>
            )}
        </div>
    );
}
