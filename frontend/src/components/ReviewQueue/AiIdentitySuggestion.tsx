import { useState } from 'react';
import { SvActionButton, SvNotice } from '../../app/components/synapse';
import { parseAiIdentity, type AiIdentity } from './aiIdentity';

function describe(s: AiIdentity): string {
    const year = s.year ? ` (${s.year})` : '';
    const season = s.content_type === 'tv' && s.season != null ? `, season ${s.season}` : '';
    const kind = s.content_type === 'tv' ? 'TV show' : 'movie';
    const pct = s.confidence != null ? ` · ${Math.round(s.confidence * 100)}% sure` : '';
    return `${s.name}${year}${season} · ${kind}${pct}`;
}

/**
 * Shows what the AI thinks a disc is when identification was unsure, with a
 * one-click **Use suggestion** that re-identifies the disc through the normal
 * `/re-identify` path. Renders nothing when there is no usable suggestion.
 */
export function AiIdentitySuggestion({
    jobId,
    raw,
    onApplied,
}: {
    jobId: number | string;
    raw?: string | null;
    onApplied?: () => void;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const s = parseAiIdentity(raw);
    if (!s) return null;

    if (s.status === 'pending') {
        return (
            <SvNotice tone="info" testid="ai-identity-pending">
                › Asking the AI which movie or show this disc is…
            </SvNotice>
        );
    }
    if (s.status === 'applied' && s.name) {
        return (
            <SvNotice tone="success" testid="ai-identity-applied">
                › Identified by the AI as {describe(s)}
                {s.reason ? ` — ${s.reason}` : ''}
            </SvNotice>
        );
    }
    if (s.status !== 'ready' || !s.name || s.tmdb_id == null || !s.content_type) return null;

    const apply = async () => {
        setBusy(true);
        setError(null);
        try {
            const res = await fetch(`/api/jobs/${jobId}/re-identify`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    title: s.name,
                    content_type: s.content_type,
                    tmdb_id: s.tmdb_id,
                    ...(s.content_type === 'tv' && s.season != null ? { season: s.season } : {}),
                }),
            });
            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                throw new Error(body.detail || `HTTP ${res.status}`);
            }
            onApplied?.();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    };

    return (
        <SvNotice tone="info" testid="ai-identity-suggestion">
            <span style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <span>› AI suggests {describe(s)}</span>
                {s.reason && <span style={{ opacity: 0.85 }}>{s.reason}</span>}
                {error && <span data-testid="ai-identity-error">Couldn't apply it: {error}</span>}
                <span>
                    <SvActionButton tone="cyan" size="sm" onClick={apply} disabled={busy}>
                        {busy ? 'Applying…' : 'Use suggestion'}
                    </SvActionButton>
                </span>
            </span>
        </SvNotice>
    );
}
