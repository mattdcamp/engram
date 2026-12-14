import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { SeasonRosterResponse } from '../api/generated/types.gen';
import { invalidateRoster } from '../api/ordering';
import { errorText } from '../api/queries';
import {
    MAX_SUBTITLE_FILES,
    commitSubtitles,
    previewSubtitles,
    type SubtitlePreview,
} from '../api/subtitles';
import { plural } from '../format';
import { Modal, CloseButton } from '../history/Modal';
import { BUTTON, FOCUS } from '../history/styles';
import { episodeCode as code, missingReferences, outcomeText } from './subtitles';

/** One uploaded file in the preview, with the episode it would be saved for. */
interface Row {
    filename: string;
    content: string;
    season: number | null;
    episode: number | null;
    status: SubtitlePreview['status'];
    warning: string | null;
    chosen: boolean;
}

const STATUS: Record<Row['status'], string> = {
    ready: 'Ready',
    already_covered: 'Already has a reference; not needed',
    unparseable: 'Episode not in the file name: enter it',
    invalid_content: 'Not a subtitle file',
    duplicate: 'Same episode as another file here',
};

/** Rows that can be ticked: a subtitle file, not already covered, with an episode. */
const usable = (row: Row) =>
    row.status !== 'invalid_content' && row.status !== 'already_covered' && row.season != null && row.episode != null;

function readText(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(file);
    });
}

/**
 * In review, when the show has episodes with no reference subtitles: says
 * matching could not work for them, and takes subtitle files to fill the gap.
 * The files are previewed first (which episode each is for), then saved as
 * the show's references. Saving does not match the disc again: the person is
 * told so and offered the re-match, which asks first as it always does.
 */
export function SubtitleUpload({
    jobId,
    roster,
    canRematch,
    onRematch,
}: {
    jobId: number;
    roster: SeasonRosterResponse;
    /** A re-match of every track can be started now. */
    canRematch: boolean;
    /** Ask to re-match every track (the review card's own confirmation). */
    onRematch: () => void;
}) {
    const queryClient = useQueryClient();
    const missing = missingReferences(roster);
    const [open, setOpen] = useState(false);
    const [rows, setRows] = useState<Row[]>([]);
    const [busy, setBusy] = useState<'reading' | 'saving' | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [saved, setSaved] = useState<{ added: string[]; notAdded: string[] } | null>(null);
    const folderInput = useRef<HTMLInputElement>(null);

    // A folder picker is not a standard input attribute in React's types; the input exists only while the dialog is open.
    useEffect(() => {
        folderInput.current?.setAttribute('webkitdirectory', '');
    });

    if (missing.length === 0 && !saved) return null;

    const start = () => {
        setRows([]);
        setError(null);
        setOpen(true);
    };

    const pick = async (input: HTMLInputElement) => {
        const files = Array.from(input.files ?? []).filter((f) => f.name.toLowerCase().endsWith('.srt'));
        input.value = '';
        if (files.length === 0) {
            setError('No .srt files were picked.');
            return;
        }
        if (files.length > MAX_SUBTITLE_FILES) {
            setError(`Pick at most ${MAX_SUBTITLE_FILES} files at a time.`);
            return;
        }
        setBusy('reading');
        setError(null);
        try {
            const read = await Promise.all(files.map(async (f) => ({ filename: f.name, content: await readText(f) })));
            const content = new Map(read.map((f) => [f.filename, f.content]));
            const results = await previewSubtitles(jobId, read);
            setRows(
                results.map((r) => ({
                    filename: r.filename,
                    content: content.get(r.filename) ?? '',
                    season: r.season ?? null,
                    episode: r.episode ?? null,
                    status: r.status,
                    warning: r.warning ?? null,
                    chosen: r.status === 'ready',
                })),
            );
        } catch (e) {
            setError(errorText(e));
        } finally {
            setBusy(null);
        }
    };

    const update = (filename: string, change: Partial<Row>) =>
        setRows((prev) =>
            prev.map((row) => {
                if (row.filename !== filename) return row;
                const next = { ...row, ...change };
                // Entering the episode by hand ticks the file once it has both numbers.
                if ('season' in change || 'episode' in change) next.chosen = usable(next);
                return next;
            }),
        );

    const chosen = rows.filter((r) => r.chosen && usable(r));

    const save = async () => {
        setBusy('saving');
        setError(null);
        try {
            const outcomes = await commitSubtitles(
                jobId,
                chosen.map((r) => ({ filename: r.filename, season: r.season!, episode: r.episode!, content: r.content })),
            );
            setSaved(outcomeText(outcomes));
            setOpen(false);
            setRows([]);
            await invalidateRoster(queryClient, jobId);
        } catch (e) {
            setError(errorText(e));
        } finally {
            setBusy(null);
        }
    };

    const listed = missing.length > 8 ? `${missing.slice(0, 8).join(', ')} and ${missing.length - 8} more` : missing.join(', ');

    return (
        <div className="flex flex-col gap-2 border-t border-line px-3 py-2" data-testid="missing-references">
            {missing.length > 0 && (
                <p className="text-sm break-words text-warn">
                    {missing.length === 1
                        ? `${missing[0]} has no reference subtitles, so Engram can't match it by its dialogue. Choose its track yourself, or upload a subtitle file for it.`
                        : `${missing.length} episodes have no reference subtitles (${listed}), so Engram can't match them by their dialogue. Choose them yourself, or upload subtitle files for them.`}
                </p>
            )}
            {saved && (
                <div role="status" className="text-sm break-words text-muted" data-testid="subtitle-upload-result">
                    <p className="text-ink">
                        {saved.added.length > 0
                            ? `Saved subtitles for ${saved.added.join(', ')}.`
                            : 'No subtitles were saved.'}
                    </p>
                    {saved.notAdded.length > 0 && <p>Not saved: {saved.notAdded.join('; ')}.</p>}
                    {saved.added.length > 0 && (
                        <p>The tracks are not matched again by themselves. Re-match them to use the new subtitles.</p>
                    )}
                </div>
            )}
            <div className="-ml-3 flex flex-wrap">
                {missing.length > 0 && (
                    <button type="button" onClick={start} className={BUTTON.plain} data-testid="subtitle-upload-open">
                        Upload subtitles
                    </button>
                )}
                {saved && saved.added.length > 0 && (
                    <button
                        type="button"
                        onClick={onRematch}
                        disabled={!canRematch}
                        className={BUTTON.plain}
                        data-testid="subtitle-upload-rematch"
                    >
                        Re-match all tracks
                    </button>
                )}
            </div>

            <Modal
                open={open}
                onOpenChange={(next) => busy !== 'saving' && setOpen(next)}
                title="Upload subtitles"
                description="Pick this show's .srt files. Engram reads the episode from each file name: check it before saving."
            >
                <div className="mt-3 flex flex-col gap-3" data-testid="subtitle-upload">
                    <div className="flex flex-wrap gap-2">
                        <label className={`${BUTTON.plain} cursor-pointer border border-line`}>
                            Choose files
                            <input
                                type="file"
                                multiple
                                accept=".srt"
                                className="sr-only"
                                disabled={busy != null}
                                onChange={(e) => void pick(e.currentTarget)}
                                data-testid="subtitle-upload-files"
                            />
                        </label>
                        <label className={`${BUTTON.plain} hidden cursor-pointer border border-line sm:inline-block`}>
                            Choose a folder
                            <input
                                ref={folderInput}
                                type="file"
                                multiple
                                className="sr-only"
                                disabled={busy != null}
                                onChange={(e) => void pick(e.currentTarget)}
                                data-testid="subtitle-upload-folder"
                            />
                        </label>
                    </div>
                    {busy === 'reading' && (
                        <p role="status" className="text-sm text-muted">
                            Reading the files…
                        </p>
                    )}
                    {error && (
                        <p role="alert" className="text-sm break-words text-bad">
                            {error}
                        </p>
                    )}
                    {rows.length > 0 && (
                        <ul className="flex flex-col divide-y divide-line rounded-md border border-line" aria-label="Files picked">
                            {rows.map((row) => {
                                const label = row.season != null && row.episode != null ? code(row.season, row.episode) : 'Episode not known';
                                return (
                                    <li key={row.filename} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm" data-subtitle-file={row.filename}>
                                        <input
                                            type="checkbox"
                                            aria-label={`Save ${row.filename} as ${label}`}
                                            checked={row.chosen && usable(row)}
                                            disabled={!usable(row) || busy != null}
                                            onChange={(e) => update(row.filename, { chosen: e.target.checked })}
                                            className={`size-4 accent-accent ${FOCUS}`}
                                        />
                                        <span className="w-16 font-medium tabular-nums">{label}</span>
                                        <span className="min-w-0 flex-1 basis-40 truncate text-muted" title={row.filename}>
                                            {row.filename}
                                        </span>
                                        {row.status === 'unparseable' ? (
                                            <span className="flex items-center gap-2">
                                                <input
                                                    type="number"
                                                    min={0}
                                                    inputMode="numeric"
                                                    aria-label={`Season for ${row.filename}`}
                                                    placeholder="Season"
                                                    value={row.season ?? ''}
                                                    onChange={(e) => update(row.filename, { season: e.target.value === '' ? null : Number(e.target.value) })}
                                                    className={`w-20 rounded-md border border-line bg-raised px-2 py-1 text-base sm:text-sm ${FOCUS}`}
                                                />
                                                <input
                                                    type="number"
                                                    min={1}
                                                    inputMode="numeric"
                                                    aria-label={`Episode for ${row.filename}`}
                                                    placeholder="Episode"
                                                    value={row.episode ?? ''}
                                                    onChange={(e) => update(row.filename, { episode: e.target.value === '' ? null : Number(e.target.value) })}
                                                    className={`w-20 rounded-md border border-line bg-raised px-2 py-1 text-base sm:text-sm ${FOCUS}`}
                                                />
                                            </span>
                                        ) : (
                                            <span className={row.status === 'ready' ? 'text-good' : 'text-faint'}>{STATUS[row.status]}</span>
                                        )}
                                        {row.warning && row.status !== 'invalid_content' && row.status !== 'duplicate' && (
                                            <span className="basis-full text-xs text-warn">{row.warning}</span>
                                        )}
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                    <div className="flex justify-end gap-2">
                        <CloseButton />
                        <button
                            type="button"
                            onClick={() => void save()}
                            disabled={busy != null || chosen.length === 0}
                            className={BUTTON.primary}
                            data-testid="subtitle-upload-save"
                        >
                            {busy === 'saving' ? 'Saving…' : chosen.length > 0 ? `Save ${plural(chosen.length, 'file')}` : 'Save'}
                        </button>
                    </div>
                </div>
            </Modal>
        </div>
    );
}
