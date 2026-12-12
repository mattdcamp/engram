import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { BlockedUnit, StartOutcome } from '../api/importing';
import { jobsQuery, type Job } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { jobName } from '../format';
import { FOCUS } from './FolderBrowser';
import { leaf } from './paths';

function unitName(unit: BlockedUnit): string {
    const show = unit.show_name ?? leaf(unit.display_path);
    return unit.season != null ? `${show} · Season ${unit.season}` : show;
}

function DiscLink({ id, jobs }: { id: number; jobs: Job[] | undefined }) {
    const job = jobs?.find((j) => j.id === id);
    return (
        <Link to="/" hash={`job-${id}`} className={`rounded text-accent hover:underline ${FOCUS}`}>
            {job ? jobName(job) : `Disc ${id}`}
        </Link>
    );
}

/** What the last start did: discs started (linked to home), units refused and why. */
export function Outcome({ outcomes, force }: { outcomes: StartOutcome[]; force: Command }) {
    const { data: jobs } = useQuery(jobsQuery());
    const started = outcomes.reduce((n, o) => n + o.jobIds.length, 0);
    const blocked = outcomes.reduce((n, o) => n + o.blocked.length, 0);
    const failed = outcomes.filter((o) => o.error);
    const all = started + blocked;
    return (
        <section aria-label="Import result" aria-live="polite" className="rounded-2xl bg-surface p-4 ring-1 ring-line/70">
            <h2 className="font-semibold">
                {failed.length === outcomes.length
                    ? 'The import didn’t start'
                    : blocked === 0
                      ? `Started ${started === 1 ? '1 disc' : `${started} discs`}`
                      : `Started ${started} of ${all}`}
            </h2>
            <ul className="mt-2 flex flex-col gap-3 text-sm">
                {outcomes.map((outcome) => (
                    <li key={outcome.path} data-outcome-path={outcome.path}>
                        <p className="font-medium break-words">{leaf(outcome.path)}</p>
                        {outcome.error && (
                            <p role="alert" className="mt-1 rounded-lg bg-bad/10 px-3 py-2 break-words text-bad">
                                Couldn’t start: {outcome.error}
                            </p>
                        )}
                        {outcome.jobIds.length > 0 && (
                            <p className="mt-1 text-muted">
                                Started:{' '}
                                {outcome.jobIds.map((id, i) => (
                                    <span key={id}>
                                        {i > 0 && ', '}
                                        <DiscLink id={id} jobs={jobs} />
                                    </span>
                                ))}
                            </p>
                        )}
                        {outcome.blocked.length > 0 && (
                            <ul className="mt-1 flex flex-col gap-1.5">
                                {outcome.blocked.map((unit) => (
                                    <li key={unit.unit_key} data-blocked={unit.reason} className="rounded-lg bg-warn/10 px-3 py-2">
                                        <p className="font-medium break-words">{unitName(unit)}</p>
                                        <p className="text-warn">
                                            {unit.reason === 'in_flight' ? (
                                                <>
                                                    Not started: Engram is already working on this
                                                    {unit.job_ids.length > 0 && ' ('}
                                                    {unit.job_ids.map((id, i) => (
                                                        <span key={id}>
                                                            {i > 0 && ', '}
                                                            <DiscLink id={id} jobs={jobs} />
                                                        </span>
                                                    ))}
                                                    {unit.job_ids.length > 0 && ')'}.
                                                </>
                                            ) : (
                                                'Not started: this was imported before.'
                                            )}
                                        </p>
                                        <p className="text-xs break-all text-faint">{unit.display_path}</p>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </li>
                ))}
            </ul>
            {started > 0 && (
                <p className="mt-3 text-sm text-muted">
                    New discs appear on the{' '}
                    <Link to="/" className={`rounded text-accent hover:underline ${FOCUS}`}>
                        home screen
                    </Link>{' '}
                    as Engram works through them.
                </p>
            )}
            {force.enabled !== false && (
                <div className="mt-3">
                    <CommandButton command={force} />
                </div>
            )}
        </section>
    );
}
