import type { Job } from '../api/queries';

/** One fact about where a disc came from. `full` is the whole value when `value` is shortened. */
export type DiscFact = { key: string; label: string; value: string; full?: string };

/** The last two folders of a path ("…/Season 2/Disc 3"), which tell imported discs apart. */
export function pathTail(path: string): string {
    const parts = path.split(/[\\/]+/).filter(Boolean);
    return parts.length <= 2 ? parts.join('/') || path : `…/${parts.slice(-2).join('/')}`;
}

/**
 * What tells this disc apart from others of the same show once it has a name:
 * which disc of the set, TheDiscDB's code for it, the disc label, and the drive
 * or import folder. Missing facts are left out. Disc 1 is left out too: it is
 * the default when the label names no disc, so it says nothing.
 */
export function discFacts(job: Job): DiscFact[] {
    const facts: DiscFact[] = [];
    if (job.disc_number != null && job.disc_number > 1) facts.push({ key: 'disc', label: 'Disc', value: String(job.disc_number) });
    if (job.discdb_disc_slug) facts.push({ key: 'discdb', label: 'DiscDB', value: job.discdb_disc_slug });
    if (job.volume_label) facts.push({ key: 'label', label: 'Label', value: job.volume_label });
    if (job.drive_id === 'import') {
        if (job.staging_path) facts.push({ key: 'source', label: 'From', value: pathTail(job.staging_path), full: job.staging_path });
    } else if (job.drive_id && job.drive_id !== 'staging') {
        facts.push({ key: 'drive', label: 'Drive', value: job.drive_id });
    }
    facts.push({ key: 'job', label: 'Job', value: `#${job.id}` });
    return facts;
}
