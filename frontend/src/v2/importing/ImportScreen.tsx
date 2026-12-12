import { useMutation, useQueries, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import {
    browseKey,
    browseQuery,
    importDefaultsQuery,
    importErrorText,
    previewQuery,
    startImports,
    type DestinationMode,
    type StartOutcome,
    type StartRequest,
} from '../api/importing';
import { jobsKey } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { useCommands } from '../commands/useCommands';
import { plural } from '../format';
import { ProgressBar } from '../ui/ProgressBar';
import { Breadcrumbs, FOCUS, FolderList } from './FolderBrowser';
import { Outcome } from './Outcome';
import { leaf, previewTotals, size } from './paths';
import { PreviewCard } from './PreviewCard';

const SECTION = 'Import';

const DESTINATIONS: { value: DestinationMode; label: string; hint: string }[] = [
    { value: 'library', label: 'Organize into library', hint: 'Filed into your Movies and TV library folders.' },
    { value: 'in_place', label: 'Organize in place', hint: 'Renamed and sorted inside the folder you picked.' },
];

/**
 * Drop in-flight blocks that are only the jobs this page itself just started
 * (the server rescans on each start, so a forced re-import or two selected
 * folders that overlap report our own new jobs back as "already processing").
 */
function settle(outcomes: StartOutcome[], ours: ReadonlySet<number>): StartOutcome[] {
    return outcomes.map((o) => ({
        ...o,
        blocked: o.blocked.filter((b) => !(b.reason === 'in_flight' && b.job_ids.every((id) => ours.has(id)))),
    }));
}

/** v2 import: browse the server's folders, pick what to bring in, see what Engram found, start. */
export function Import() {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const search = useSearch({ from: '/import' });
    const { data: defaults } = useSuspenseQuery(importDefaultsQuery());
    const path = search.path ?? defaults.path ?? '';
    const browse = useQuery(browseQuery(path));
    const listing = browse.data;
    const cwd = listing?.cwd ?? null;

    const [typed, setTyped] = useState<string | null>(null);
    const [opening, setOpening] = useState<string | null>(null);
    const [openError, setOpenError] = useState<{ path: string; text: string } | null>(null);
    const [cameFrom, setCameFrom] = useState<string | null>(null);
    const [selected, setSelected] = useState<string[]>([]);
    const [destination, setDestination] = useState<DestinationMode | null>(null);
    const [outcomes, setOutcomes] = useState<StartOutcome[] | null>(null);
    const [ours, setOurs] = useState<ReadonlySet<number>>(new Set());
    const latestOpen = useRef<string | null>(null);
    const mode = destination ?? defaults.destination;

    const previews = useQueries({ queries: selected.map((p) => previewQuery(p)) });

    const start = useMutation({
        mutationFn: startImports,
        onSuccess: (results, request) => {
            const mine = new Set(ours);
            for (const r of results) for (const id of r.jobIds) mine.add(id);
            setOurs(mine);
            const settled = settle(results, mine);
            // A forced retry replaces those paths' results; a fresh start replaces all.
            setOutcomes((before) =>
                request.forceKeys && before
                    ? before.map((o) => settled.find((s) => s.path === o.path) ?? o)
                    : settled,
            );
            if (!request.forceKeys) setSelected((now) => now.filter((p) => !request.paths.includes(p)));
            void queryClient.invalidateQueries({ queryKey: jobsKey() });
            void queryClient.invalidateQueries({ queryKey: importDefaultsQuery().queryKey });
        },
    });

    /** Open a folder. One already opened shows at once; a new one only once the server answers. */
    async function open(target: string, from: string | null = null) {
        latestOpen.current = target;
        setOpenError(null);
        if (queryClient.getQueryData(browseKey(target)) === undefined) {
            setOpening(target);
            try {
                await queryClient.fetchQuery(browseQuery(target));
            } catch (error) {
                if (latestOpen.current === target) {
                    setOpening(null);
                    setOpenError({ path: target, text: importErrorText(error) });
                }
                return;
            }
            if (latestOpen.current !== target) return;
            setOpening(null);
        }
        setCameFrom(from);
        setTyped(null);
        void navigate({ to: '/import', search: { path: target } });
    }

    const toggle = (p: string) => setSelected((now) => (now.includes(p) ? now.filter((x) => x !== p) : [...now, p]));

    const ready = previews.every((q) => q.data !== undefined && !q.isError);
    const totals = previews.reduce(
        (sum, q) => {
            if (!q.data) return sum;
            const t = previewTotals(q.data);
            return { jobs: sum.jobs + t.jobs, files: sum.files + t.files, backups: sum.backups + t.backups, bytes: sum.bytes + t.bytes };
        },
        { jobs: 0, files: 0, backups: 0, bytes: 0 },
    );
    const forceable = (outcomes ?? []).filter((o) => o.blocked.some((b) => b.reason === 'already_imported'));
    const forceCount = forceable.reduce((n, o) => n + o.blocked.filter((b) => b.reason === 'already_imported').length, 0);
    const run = (request: StartRequest) => start.mutate(request);

    const typedPath = (typed ?? '').trim();
    const go: Command = {
        id: 'import.go',
        name: 'Open',
        section: SECTION,
        keywords: 'path folder type paste',
        enabled: typed !== null && typedPath !== '',
        perform: () => void open(typedPath),
    };
    const up: Command = {
        id: 'import.up',
        name: 'Up a folder',
        section: SECTION,
        keywords: 'parent back',
        enabled: cwd !== null,
        perform: () => void open(listing?.parent ?? '', cwd),
    };
    const drives: Command = {
        id: 'import.drives',
        name: 'Show drives',
        section: SECTION,
        keywords: 'roots top',
        enabled: path !== '' || openError !== null,
        perform: () => void open(''),
    };
    const selectFolder: Command = {
        id: 'import.select-folder',
        name: cwd && selected.includes(cwd) ? 'Unselect this folder' : 'Select this folder',
        section: SECTION,
        enabled: cwd !== null,
        perform: () => cwd && toggle(cwd),
    };
    const clear: Command = {
        id: 'import.clear',
        name: 'Clear the selection',
        section: SECTION,
        enabled: selected.length > 0 && !start.isPending,
        perform: () => setSelected([]),
    };
    const startCommand: Command = {
        id: 'import.start',
        name:
            selected.length === 0
                ? 'Select something to import'
                : !ready
                  ? 'Looking…'
                  : totals.jobs === 0
                    ? 'Nothing to import'
                    : `Start import · ${plural(totals.jobs, 'job')}`,
        section: SECTION,
        keywords: 'begin go import',
        enabled: selected.length > 0 && ready && totals.jobs > 0,
        busy: start.isPending && !start.variables?.forceKeys,
        perform: () => run({ paths: selected, destination: mode }),
    };
    const force: Command = {
        id: 'import.force',
        name: `Import ${forceCount === 1 ? 'it' : `these ${forceCount}`} again anyway`,
        section: SECTION,
        keywords: 'reimport force redo',
        enabled: forceCount > 0,
        busy: start.isPending && !!start.variables?.forceKeys,
        perform: () =>
            run({
                paths: forceable.map((o) => o.path),
                destination: mode,
                forceKeys: Object.fromEntries(
                    forceable.map((o) => [o.path, o.blocked.filter((b) => b.reason === 'already_imported').map((b) => b.unit_key)]),
                ),
            }),
    };
    const removes: Command[] = selected.map((p) => ({
        id: `import.unselect:${p}`,
        name: `Remove ${leaf(p)} from the import`,
        section: SECTION,
        enabled: !start.isPending,
        perform: () => toggle(p),
    }));
    useCommands([go, up, drives, selectFolder, clear, startCommand, force, ...removes]);

    const selectedSet = new Set(selected);
    const shownError = openError ?? (browse.isError && !listing ? { path, text: importErrorText(browse.error) } : null);

    return (
        <div className="flex flex-col gap-5">
            <div>
                <h1 className="text-xl font-semibold tracking-tight">Import</h1>
                <p className="mt-1 text-sm text-muted">
                    Bring in videos or disc backups that are already on the server’s disks.
                </p>
            </div>

            <section aria-label="Folders on the server" className="flex flex-col gap-3 rounded-2xl bg-surface p-3 ring-1 ring-line/70 sm:p-4">
                <form
                    className="flex gap-2"
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (go.enabled) go.perform();
                    }}
                >
                    <label className="sr-only" htmlFor="import-path">
                        Folder on the server
                    </label>
                    <input
                        id="import-path"
                        value={typed ?? cwd ?? ''}
                        onChange={(event) => setTyped(event.target.value)}
                        placeholder="Type or paste a folder path"
                        spellCheck={false}
                        autoComplete="off"
                        className={`min-w-0 flex-1 rounded-lg bg-canvas px-3 py-2 font-mono text-sm ring-1 ring-line ${FOCUS}`}
                    />
                    <CommandButton command={go} look="quiet" />
                </form>

                <Breadcrumbs cwd={cwd} onOpen={(p) => void open(p)} />

                <div className="flex flex-wrap gap-2">
                    <CommandButton command={up} look="plain" />
                    <CommandButton command={selectFolder} look="quiet" />
                </div>

                {opening !== null && (
                    <div role="status" className="flex flex-col gap-1.5 text-sm text-muted">
                        Opening {leaf(opening) || 'drives'}…
                        <ProgressBar value={null} label="Opening folder" />
                    </div>
                )}
                {shownError && (
                    <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg bg-bad/10 px-3 py-2 text-sm text-bad">
                        <p className="min-w-0 flex-1 break-words">
                            Couldn’t open {shownError.path ? <span className="break-all">{shownError.path}</span> : 'the drives list'}:{' '}
                            {shownError.text}
                        </p>
                        {drives.enabled !== false && <CommandButton command={drives} look="plain" />}
                    </div>
                )}

                {listing ? (
                    <div data-scroll className="max-h-[60vh] overflow-y-auto overscroll-contain">
                        <FolderList
                            key={cwd ?? ''}
                            listing={listing}
                            selected={selectedSet}
                            cameFrom={cameFrom}
                            onOpen={(p) => void open(p)}
                            onToggle={toggle}
                        />
                    </div>
                ) : (
                    !shownError && (
                        <div role="status" className="flex flex-col gap-1.5 text-sm text-muted">
                            Opening {path ? leaf(path) : 'drives'}…
                            <ProgressBar value={null} label="Opening folder" />
                        </div>
                    )
                )}
            </section>

            {selected.length > 0 && (
                <section aria-label="To import" className="flex flex-col gap-3 rounded-2xl bg-surface p-3 ring-1 ring-line/70 sm:p-4">
                    <div className="flex items-center gap-2">
                        <h2 className="flex-1 font-semibold">To import</h2>
                        <CommandButton command={clear} look="plain" />
                    </div>
                    <ul className="flex flex-col gap-2">
                        {selected.map((p, i) => (
                            <PreviewCard key={p} path={p} query={previews[i]} remove={removes[i]} />
                        ))}
                    </ul>

                    <fieldset className="flex flex-col gap-2">
                        <legend className="mb-1 text-sm font-medium">Where the files go</legend>
                        {DESTINATIONS.map((d) => (
                            <label key={d.value} className="flex cursor-pointer items-start gap-2 text-sm">
                                <input
                                    type="radio"
                                    name="import-destination"
                                    value={d.value}
                                    checked={mode === d.value}
                                    onChange={() => setDestination(d.value)}
                                    className={`mt-0.5 accent-[var(--color-accent)] ${FOCUS}`}
                                />
                                <span>
                                    <span className="font-medium">{d.label}</span>
                                    <span className="block text-muted">{d.hint}</span>
                                </span>
                            </label>
                        ))}
                    </fieldset>

                    <div className="flex flex-wrap items-center gap-3 border-t border-line/60 pt-3">
                        <p className="min-w-0 flex-1 text-sm text-muted" data-totals>
                            {plural(totals.jobs, 'job')} · {plural(totals.files, 'file')}
                            {totals.backups > 0 && ` · ${plural(totals.backups, 'disc backup')}`} · {size(totals.bytes)}
                        </p>
                        <CommandButton command={startCommand} look="primary" />
                    </div>
                    <p className="text-xs text-faint">Engram looks again when the import starts, so the result can differ.</p>
                </section>
            )}

            {outcomes && <Outcome outcomes={outcomes} force={force} />}
        </div>
    );
}
