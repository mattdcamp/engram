import { useQuery } from '@tanstack/react-query';
import { storageQuery, type StorageVolume } from '../api/dashboard';
import { bytes } from './discPhase';

const ROLE_LABELS: Record<string, string> = { staging: 'Staging', movies: 'Movies', tv: 'TV' };

/** Under 5% left, or under 25 GB: about one Blu-ray. */
const isLow = (v: StorageVolume) =>
    v.free_bytes != null && v.total_bytes != null && (v.free_bytes < v.total_bytes * 0.05 || v.free_bytes < 25e9);

/** Free space where Engram writes: one figure per disk, roles on the same disk named together. */
export function Storage() {
    const { data } = useQuery(storageQuery());
    const volumes = data?.volumes ?? [];
    const measured = volumes.filter((v) => v.free_bytes != null && !v.same_volume_as);
    if (measured.length === 0) return null;
    return (
        <section aria-label="Free space" className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted">
            {measured.map((volume) => {
                const roles = [volume.role, ...volumes.filter((v) => v.same_volume_as === volume.role).map((v) => v.role)];
                const low = isLow(volume);
                return (
                    <p key={volume.role} className={low ? 'font-medium text-warn' : undefined}>
                        {roles.map((r) => ROLE_LABELS[r] ?? r).join(' + ')}:{' '}
                        <span className="tabular-nums">{bytes(volume.free_bytes ?? 0)} free</span>
                        {low && ' (running low)'}
                    </p>
                );
            })}
        </section>
    );
}
