/** Under a TMDB result: TMDB lists this show without the disc's season. Nothing when there is nothing to say. */
export function SeasonNote({ note }: { note: string | undefined }) {
    if (!note) return null;
    return (
        <span className="mt-1 block text-sm text-warn" data-season-missing>
            {note}
        </span>
    );
}
