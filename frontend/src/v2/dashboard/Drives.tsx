import { Dialog } from '@base-ui/react/dialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import {
    armedDrivesKey,
    armedDrivesQuery,
    armMutation,
    disarmMutation,
    drivesQuery,
    parkedDiscsQuery,
    type ArmedIdentity,
    type ParkedDisc,
} from '../api/dashboard';
import { tmdbSearchQuery } from '../api/identity';
import { errorText, type Job } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import { useCommands } from '../commands/useCommands';
import { jobName } from '../format';
import { useDebounced } from '../ui/useDebounced';
import { driveStates, type DriveState } from './driveState';
import type { Outcome } from './useDiscActions';

const OUTCOME_TONE = { good: 'text-good', warn: 'text-warn', bad: 'text-bad' };

function identityText(identity: ArmedIdentity): string {
    const parts = [identity.title];
    if (identity.content_type === 'tv') parts.push(identity.season != null ? `season ${identity.season}` : 'TV');
    else parts.push('movie');
    if (identity.disc_number) parts.push(`disc ${identity.disc_number}`);
    return parts.join(' · ');
}

const SEARCH_DELAY_MS = 300;
const KIND_LABEL = { tv: 'TV show', movie: 'Movie' } as const;

/** The TMDB entry an armed drive is tied to, so the disc skips the name lookup. */
interface TmdbPick {
    tmdbId: number;
    title: string;
    year: string;
    kind: 'tv' | 'movie';
}

const inputClass =
    'w-full rounded-md border border-line bg-canvas px-3 py-2 text-base text-ink sm:text-sm placeholder:text-faint focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none';

/**
 * Tell Engram what the next disc in a drive is, so it rips without asking.
 * Typing a title lists TMDB matches; picking one ties the drive to that exact
 * show or film. A title with no pick is still accepted and looked up later.
 */
function ArmDialog({ driveId, open, onClose, onArmed }: { driveId: string; open: boolean; onClose: () => void; onArmed: (o: Outcome) => void }) {
    const queryClient = useQueryClient();
    const [title, setTitle] = useState('');
    const [contentType, setContentType] = useState<'tv' | 'movie'>('tv');
    const [season, setSeason] = useState('1');
    const [disc, setDisc] = useState('');
    const [pick, setPick] = useState<TmdbPick | null>(null);
    const searched = useDebounced(title.trim(), SEARCH_DELAY_MS);
    const search = useQuery({ ...tmdbSearchQuery(searched), enabled: searched !== '' && !pick });
    const waiting = !pick && title.trim() !== '' && (title.trim() !== searched || search.isFetching);
    const results = pick || title.trim() !== searched ? [] : (search.data?.results ?? []).slice(0, 6);
    const arm = useMutation({
        ...armMutation(),
        onSuccess: () => {
            void queryClient.invalidateQueries({ queryKey: armedDrivesKey() });
            onArmed({ tone: 'good', text: `Drive ${driveId} is armed. The next disc there rips as ${title.trim()}.` });
            onClose();
        },
    });
    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (!title.trim()) return;
        arm.mutate({
            body: {
                drive_id: driveId,
                title: title.trim(),
                content_type: contentType,
                season: contentType === 'tv' && season !== '' ? Number(season) : null,
                disc_number: disc !== '' ? Number(disc) : null,
                tmdb_id: pick?.tmdbId ?? null,
            },
        });
    };
    return (
        <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
            <Dialog.Portal>
                <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm" />
                <Dialog.Popup className="fixed top-1/2 left-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-lg bg-surface p-4 text-ink shadow-lg border border-line">
                    <Dialog.Title className="text-base font-semibold">Arm drive {driveId}</Dialog.Title>
                    <Dialog.Description className="mt-1 text-sm text-muted">
                        The next disc put in this drive takes this name and rips without stopping to ask. Episodes are still matched automatically.
                    </Dialog.Description>
                    <form onSubmit={submit} className="mt-3 flex flex-col gap-2">
                        <label className="flex flex-col gap-1 text-sm">
                            Title
                            <input
                                className={inputClass}
                                value={title}
                                onChange={(e) => {
                                    setTitle(e.target.value);
                                    setPick(null);
                                }}
                                required
                                autoComplete="off"
                            />
                        </label>
                        {pick ? (
                            <p data-testid="arm.tmdb-pick" className="flex flex-wrap items-center gap-2 text-sm text-muted">
                                <span className="min-w-0 flex-1 break-words">
                                    TMDB: <span className="text-ink">{pick.title}</span>
                                    {pick.year ? ` (${pick.year})` : ''} · {KIND_LABEL[pick.kind]}
                                </span>
                                <button
                                    type="button"
                                    onClick={() => setPick(null)}
                                    className="rounded-md border border-line px-2 py-1 text-sm font-medium text-ink hover:bg-raised focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                                >
                                    Change
                                </button>
                            </p>
                        ) : (
                            title.trim() !== '' && (
                                <div data-testid="arm.tmdb-results" className="flex flex-col gap-1">
                                    {waiting ? (
                                        <p className="text-sm text-muted">Searching TMDB…</p>
                                    ) : search.isError ? (
                                        <p className="text-sm break-words text-muted">
                                            TMDB search failed ({errorText(search.error)}). The typed title is still used.
                                        </p>
                                    ) : results.length === 0 ? (
                                        <p className="text-sm text-muted">No TMDB match. The typed title is still used.</p>
                                    ) : (
                                        <ul aria-label="TMDB matches" className="flex max-h-48 flex-col gap-1 overflow-y-auto">
                                            {results.map((r) => (
                                                <li key={`${r.type}-${r.tmdb_id}`}>
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            setPick({ tmdbId: r.tmdb_id, title: r.name, year: r.year, kind: r.type });
                                                            setTitle(r.name);
                                                            setContentType(r.type);
                                                        }}
                                                        className="w-full rounded-md border border-line px-3 py-1.5 text-left text-sm break-words hover:bg-raised focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                                                    >
                                                        {r.name}{' '}
                                                        <span className="text-muted">
                                                            {r.year ? `(${r.year}) · ` : '· '}
                                                            {KIND_LABEL[r.type]}
                                                        </span>
                                                    </button>
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </div>
                            )
                        )}
                        <fieldset className="flex flex-wrap gap-3 text-sm">
                            <legend className="mb-1">Type</legend>
                            {(['tv', 'movie'] as const).map((type) => (
                                <label key={type} className="flex items-center gap-2">
                                    <input
                                        type="radio"
                                        name="content_type"
                                        checked={contentType === type}
                                        onChange={() => {
                                            setContentType(type);
                                            // A TMDB pick is a show or a film, never both.
                                            if (pick && pick.kind !== type) setPick(null);
                                        }}
                                    />
                                    {KIND_LABEL[type]}
                                </label>
                            ))}
                        </fieldset>
                        <div className="flex flex-wrap gap-2">
                            {contentType === 'tv' && (
                                <label className="flex w-28 flex-col gap-1 text-sm">
                                    Season
                                    <input className={inputClass} type="number" min={0} value={season} onChange={(e) => setSeason(e.target.value)} />
                                </label>
                            )}
                            <label className="flex w-28 flex-col gap-1 text-sm">
                                Disc (optional)
                                <input className={inputClass} type="number" min={1} value={disc} onChange={(e) => setDisc(e.target.value)} />
                            </label>
                        </div>
                        {arm.isError && (
                            <p role="alert" className="text-sm break-words text-bad">
                                Could not arm the drive: {errorText(arm.error)}
                            </p>
                        )}
                        <div className="mt-2 flex flex-wrap justify-end gap-2">
                            <Dialog.Close className="rounded-md border border-line px-3 py-1.5 text-sm font-medium hover:bg-raised focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none">
                                Cancel
                            </Dialog.Close>
                            <button
                                type="submit"
                                disabled={!title.trim() || arm.isPending}
                                className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-on-accent hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-50"
                            >
                                {arm.isPending ? 'Arming…' : 'Arm drive'}
                            </button>
                        </div>
                    </form>
                </Dialog.Popup>
            </Dialog.Portal>
        </Dialog.Root>
    );
}

function DriveRow({ drive }: { drive: DriveState }) {
    const queryClient = useQueryClient();
    const [arming, setArming] = useState(false);
    const [outcome, setOutcome] = useState<Outcome | null>(null);
    const disarm = useMutation({
        ...disarmMutation(),
        onSuccess: () => {
            setOutcome({ tone: 'good', text: `Drive ${drive.driveId} is no longer armed.` });
            void queryClient.invalidateQueries({ queryKey: armedDrivesKey() });
        },
        onError: (error) => setOutcome({ tone: 'bad', text: `Could not disarm: ${errorText(error)}` }),
    });
    const free = drive.status === 'empty' || drive.status === 'done' || drive.status === 'failed';
    const armCommand = {
        id: `drive.arm.${drive.driveId}`,
        name: `Arm drive ${drive.driveId} for the next disc`,
        section: 'Drives',
        enabled: free && !drive.armed,
        perform: () => setArming(true),
    };
    const disarmCommand = {
        id: `drive.disarm.${drive.driveId}`,
        name: `Disarm drive ${drive.driveId}`,
        section: 'Drives',
        enabled: !!drive.armed,
        busy: disarm.isPending,
        perform: () => disarm.mutate({ body: { drive_id: drive.driveId } }),
    };
    useCommands([armCommand, disarmCommand]);
    const job: Job | null = drive.job;

    return (
        <li data-drive={drive.driveId} data-drive-status={drive.status} className="rounded-lg bg-surface p-2.5 border border-line">
            {drive.status === 'done' && job ? (
                <div className="rounded-md bg-good/10 px-3 py-2 border border-good/40">
                    <p className="text-2xl font-bold tracking-tight text-good sm:text-3xl">Done: swap the disc</p>
                    <p className="mt-1 text-sm break-words text-muted">
                        Drive {drive.driveId} has finished reading {jobName(job)}.
                    </p>
                </div>
            ) : drive.status === 'failed' && job ? (
                <div className="rounded-md bg-bad/10 px-3 py-2 border border-bad/40">
                    <p className="text-2xl font-bold tracking-tight text-bad sm:text-3xl">Failed: take the disc out</p>
                    <p className="mt-1 text-sm break-words text-muted">
                        Drive {drive.driveId}: {jobName(job)} did not finish. See its card below.
                    </p>
                </div>
            ) : (
                <p className="text-sm break-words">
                    <span className="font-medium">Drive {drive.driveId}</span>
                    <span className="text-muted">
                        {' · '}
                        {drive.status === 'reading' && job
                            ? `Reading ${jobName(job)}`
                            : drive.status === 'waiting' && job
                              ? `${jobName(job)} is waiting for you`
                              : 'Empty, ready for a disc'}
                    </span>
                </p>
            )}
            {(drive.armed || armCommand.enabled) && (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
                    {drive.armed && (
                        <span className="min-w-0 flex-1 break-words text-muted">
                            Armed: the next disc rips as <span className="text-ink">{identityText(drive.armed)}</span>
                        </span>
                    )}
                    {disarmCommand.enabled && (
                        <CommandButton command={disarmCommand} look="plain">
                            Disarm
                        </CommandButton>
                    )}
                    {armCommand.enabled && (
                        <CommandButton command={armCommand} look="plain">
                            Arm for the next disc
                        </CommandButton>
                    )}
                </div>
            )}
            <p role="status" className={outcome ? `mt-1 text-sm break-words ${OUTCOME_TONE[outcome.tone]}` : undefined}>
                {outcome?.text}
            </p>
            {arming && <ArmDialog driveId={drive.driveId} open={arming} onClose={() => setArming(false)} onArmed={setOutcome} />}
        </li>
    );
}

/** The drives, compactly: what each is doing, armed identities, and discs parked until setup is finished. */
export function Drives({ jobs }: { jobs: Job[] }) {
    const { data: drives } = useQuery(drivesQuery());
    const { data: armedData } = useQuery(armedDrivesQuery());
    const { data: parkedData } = useQuery(parkedDiscsQuery());
    const armed = ((armedData as { armed?: Record<string, ArmedIdentity> } | undefined)?.armed ?? {}) as Record<string, ArmedIdentity>;
    const parked = ((parkedData as { discs?: ParkedDisc[] } | undefined)?.discs ?? []) as ParkedDisc[];
    const serverDrives = (drives ?? []).map((d) => String((d as { drive_id?: unknown }).drive_id ?? '')).filter(Boolean);
    const states = driveStates(jobs, serverDrives, armed);
    if (states.length === 0 && parked.length === 0) return null;
    return (
        <section aria-label="Drives" className="flex flex-col gap-2">
            {parked.map((disc) => (
                <p key={disc.drive_id} className="rounded-md bg-warn/10 px-3 py-1.5 text-sm break-words text-warn border border-warn/40">
                    Disc found in drive {disc.drive_id} ({disc.volume_label || 'no label'}). Finish setup in the{' '}
                    <a href="/v1" className="font-medium underline underline-offset-2">
                        old interface
                    </a>{' '}
                    to start ripping it.
                </p>
            ))}
            {states.length > 0 && (
                <ul className="grid gap-2 sm:grid-cols-2">
                    {states.map((drive) => (
                        <DriveRow key={drive.driveId} drive={drive} />
                    ))}
                </ul>
            )}
        </section>
    );
}
