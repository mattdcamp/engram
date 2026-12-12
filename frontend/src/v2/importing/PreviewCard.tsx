import type { UseQueryResult } from '@tanstack/react-query';
import { importErrorText, type Preview, type PreviewUnit } from '../api/importing';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { plural } from '../format';
import { ProgressBar } from '../ui/ProgressBar';
import { leaf, size } from './paths';

/** Units grouped by the show Engram guessed, in the server's order. */
function byShow(units: PreviewUnit[]): [string | null, PreviewUnit[]][] {
    const groups = new Map<string | null, PreviewUnit[]>();
    for (const unit of units) groups.set(unit.show_name, [...(groups.get(unit.show_name) ?? []), unit]);
    return [...groups.entries()];
}

/** One selected folder or file: what Engram found there, or why it couldn't look. */
export function PreviewCard({
    path,
    query,
    remove,
}: {
    path: string;
    query: UseQueryResult<Preview>;
    remove: Command;
}) {
    const preview = query.data;
    return (
        <li data-selected-path={path} className="rounded-md bg-canvas p-2.5 border border-line">
            <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                    <p className="font-medium break-words">{leaf(path)}</p>
                    <p className="text-xs break-all text-faint">{path}</p>
                </div>
                <CommandButton command={remove} look="plain" className="shrink-0">
                    <span aria-hidden>✕</span>
                </CommandButton>
            </div>
            <div className="mt-2 text-sm">
                {preview ? (
                    <PreviewBody preview={preview} />
                ) : query.isError ? null : (
                    <div className="flex flex-col gap-1.5">
                        <p className="text-muted">Looking for videos…</p>
                        <ProgressBar value={null} label={`Looking in ${leaf(path)}`} />
                    </div>
                )}
                {query.isError && (
                    <p role="alert" className="mt-2 rounded-md bg-bad/10 px-3 py-2 break-words text-bad">
                        {preview ? 'Couldn’t look again: ' : 'Couldn’t look in this folder: '}
                        {importErrorText(query.error)}
                    </p>
                )}
            </div>
        </li>
    );
}

function PreviewBody({ preview }: { preview: Preview }) {
    if (preview.units.length === 0 && preview.disc_images.length === 0) {
        return <p className="text-muted">No video files or disc backups found here.</p>;
    }
    return (
        <div className="flex flex-col gap-2">
            {byShow(preview.units).map(([show, units]) => (
                <div key={show ?? ''}>
                    <p className="text-muted">
                        Engram reads this as{' '}
                        <strong className="font-semibold text-ink">{show ?? 'an unknown show or movie'}</strong>
                    </p>
                    <ul className="mt-1 flex flex-col gap-0.5">
                        {units.map((unit) => (
                            <li key={unit.season ?? 'none'} className="flex flex-wrap gap-x-2 text-sm">
                                <span className="font-medium">
                                    {unit.season != null ? `Season ${unit.season}` : 'No season folder'}
                                </span>
                                <span className="text-muted">
                                    {plural(unit.file_count, 'file')} · {size(unit.total_bytes)} · 1 job
                                </span>
                            </li>
                        ))}
                    </ul>
                </div>
            ))}
            {preview.disc_images.length > 0 && (
                <div>
                    <p className="font-medium">Disc backups</p>
                    <ul className="mt-1 flex flex-col gap-0.5">
                        {preview.disc_images.map((image) => (
                            <li key={image.path} className="flex flex-wrap gap-x-2">
                                <span className="break-all">{image.name}</span>
                                <span className="text-muted">
                                    {image.kind === 'iso' ? 'ISO' : 'Backup'} · {size(image.total_bytes)} · 1 job
                                </span>
                            </li>
                        ))}
                    </ul>
                    <p className="mt-1 text-xs text-muted">
                        Disc backups are scanned and ripped like a disc in the drive, not added as they are. Expect
                        a full rip for each one.
                    </p>
                </div>
            )}
            {preview.loose_files.length > 0 && (
                <p className="rounded-md bg-warn/10 px-3 py-2 text-warn">
                    {plural(preview.loose_files.length, 'file')} beside the Season folders won’t be imported. Move{' '}
                    {preview.loose_files.length === 1 ? 'it' : 'them'} into a Season folder to include{' '}
                    {preview.loose_files.length === 1 ? 'it' : 'them'}.
                </p>
            )}
            {preview.truncated && (
                <p className="rounded-md bg-warn/10 px-3 py-2 text-warn">
                    This folder is very large; only part of it was scanned.
                </p>
            )}
        </div>
    );
}
