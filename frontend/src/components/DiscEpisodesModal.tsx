import { useMemo, useState, KeyboardEvent } from 'react';
import { motion } from 'motion/react';
import { IcoTv } from '../app/components/icons';
import type { Job } from '../types';
import { SvPanel, SvLabel, sv } from '../app/components/synapse';
import { ApiError, reIdentifyJob, setDiscEpisodes } from '../api/client';
import { parseDiscEpisodes } from '../utils/discEpisodes';
import { useSeasonRoster } from '../hooks/useSeasonRoster';
import type { RosterEpisode } from './ReviewQueue/types';

const epCode = (n: number) => `E${String(n).padStart(2, '0')}`;
const epLabel = (e: RosterEpisode) => (e.name ? `${epCode(e.episode_number)} · ${e.name}` : epCode(e.episode_number));

/** Another disc of the show already filed this episode to the library. */
const isHad = (e: RosterEpisode) => (e.filed_by?.length ?? 0) > 0;
/** A track on this disc is already matched to it. */
const isOnThisDisc = (e: RosterEpisode) => e.status === 'assigned' || e.status === 'duplicate';

/** "E05 · Name  ✓ have (Disc 2)" — what the pickers list. */
function optionLabel(e: RosterEpisode): string {
    const notes: string[] = [];
    if (isHad(e)) {
        const discs = (e.filed_by ?? []).map((c) =>
            c.disc_number != null ? `Disc ${c.disc_number}` : c.volume_label || `job ${c.job_id}`,
        );
        notes.push(`have (${discs.join(', ')})`);
    }
    if (isOnThisDisc(e)) notes.push('on this disc');
    return notes.length ? `${epLabel(e)}  ✓ ${notes.join(', ')}` : epLabel(e);
}

interface DiscEpisodesModalProps {
    job: Job;
    onClose: () => void;
}

/** The season can be changed only where re-identify is accepted. */
const SEASON_EDITABLE_STATES = ['ripping', 'review_needed'];

function errorText(err: unknown): string {
    if (err instanceof ApiError) {
        try {
            const detail = JSON.parse(err.body)?.detail;
            if (typeof detail === 'string') return detail;
            if (Array.isArray(detail) && detail[0]?.msg) return String(detail[0].msg).replace(/^Value error, /, '');
        } catch {
            /* fall through to the generic message */
        }
    }
    return 'Could not save. Try again.';
}

/**
 * The season and episodes printed on a TV disc ("Season 1 · Episodes 5–8").
 * Matching then considers only those episodes, so a track can't land on an
 * episode from another disc of the set. Shown with the disc_episode_entry
 * setting.
 */
export default function DiscEpisodesModal({ job, onClose }: DiscEpisodesModalProps) {
    const current = parseDiscEpisodes(job.disc_episodes_json);
    const [season, setSeason] = useState(job.detected_season != null ? String(job.detected_season) : '');
    const [first, setFirst] = useState(current ? String(current[0]) : '');
    const [last, setLast] = useState(current ? String(current[current.length - 1]) : '');
    const [error, setError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const seasonEditable = SEASON_EDITABLE_STATES.includes(job.state);

    // The season's real episode list, so the first/last fields can be picked by
    // name and show the season's first and last episode as their default text.
    const seasonNum = /^\d+$/.test(season.trim()) ? parseInt(season, 10) : null;
    const { roster, loading: rosterLoading } = useSeasonRoster(String(job.id), seasonNum);
    const episodes = useMemo(
        () =>
            roster?.available && seasonNum != null && roster.season_number === seasonNum
                ? [...roster.episodes].sort((a, b) => a.episode_number - b.episode_number)
                : [],
        [roster, seasonNum],
    );
    const hasList = episodes.length > 0;
    const seasonFirst = hasList ? episodes[0] : null;
    const seasonLast = hasList ? episodes[episodes.length - 1] : null;
    // A value from another season (or a saved range off this list) shows as unpicked.
    const inList = (v: string) => episodes.some((e) => String(e.episode_number) === v);
    const firstValue = hasList && !inList(first) ? '' : first;
    const lastValue = hasList && !inList(last) ? '' : last;
    const firstNum = parseInt(firstValue, 10);
    const lastChoices = Number.isNaN(firstNum) ? episodes : episodes.filter((e) => e.episode_number >= firstNum);
    const firstEpisode = episodes.find((e) => e.episode_number === firstNum);
    const hadCount = episodes.filter(isHad).length;

    let seasonHint: string | null;
    if (seasonNum == null) seasonHint = null;
    else if (hasList && seasonFirst && seasonLast)
        seasonHint =
            `Season ${seasonNum} has ${episodes.length} episode${episodes.length === 1 ? '' : 's'}: ` +
            `${epLabel(seasonFirst)} to ${epLabel(seasonLast)}` +
            (hadCount ? `. You already have ${hadCount} of them (marked ✓ have).` : '');
    else if (rosterLoading) seasonHint = "Looking up this season's episodes…";
    else seasonHint = `Couldn't look up season ${seasonNum}'s episodes. Type the numbers instead.`;

    const save = async () => {
        const s = parseInt(season, 10);
        const f = parseInt(firstValue, 10);
        const l = lastValue.trim() === '' ? f : parseInt(lastValue, 10);
        if (Number.isNaN(s) || s < 0) return setError('Enter the season (0 for specials).');
        if (Number.isNaN(f) || Number.isNaN(l) || f < 0)
            return setError(hasList ? 'Pick the first episode.' : 'Enter the first and last episode.');
        if (l < f) return setError('The last episode comes before the first.');
        setSaving(true);
        setError(null);
        try {
            if (s !== job.detected_season) {
                await reIdentifyJob(job.id, job.detected_title ?? '', 'tv', s, job.tmdb_id ?? undefined);
            }
            await setDiscEpisodes(job.id, f, l);
            onClose();
        } catch (err) {
            setError(errorText(err));
        } finally {
            setSaving(false);
        }
    };

    const clear = async () => {
        setSaving(true);
        setError(null);
        try {
            await setDiscEpisodes(job.id, null, null);
            onClose();
        } catch (err) {
            setError(errorText(err));
        } finally {
            setSaving(false);
        }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Enter' && !saving) void save();
        if (e.key === 'Escape') onClose();
    };

    const inputStyle: React.CSSProperties = {
        width: 90,
        background: sv.bg0,
        border: `1px solid ${sv.lineMid}`,
        color: sv.cyanHi,
        fontFamily: sv.mono,
        fontSize: 13,
        padding: '10px 12px',
        outline: 'none',
    };

    const selectStyle: React.CSSProperties = { ...inputStyle, width: '100%', minWidth: 0, cursor: 'pointer' };

    const buttonStyle = (color: string, filled: boolean): React.CSSProperties => ({
        flex: 1,
        padding: '10px 16px',
        fontFamily: sv.mono,
        fontSize: 11,
        fontWeight: 700,
        letterSpacing: '0.18em',
        textTransform: 'uppercase',
        color,
        border: `1px solid ${color}${filled ? '' : '80'}`,
        background: filled ? `${color}1f` : 'transparent',
        cursor: saving ? 'wait' : 'pointer',
    });

    return (
        <motion.div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onKeyDown={handleKeyDown}
            role="dialog"
            aria-modal="true"
            aria-labelledby="disc-episodes-title"
        >
            <motion.div
                className="absolute inset-0"
                style={{ background: `${sv.bg0}d9`, backdropFilter: 'blur(4px)' }}
                onClick={onClose}
                data-testid="disc-episodes-backdrop"
            />
            <motion.div className="relative w-full max-w-md" initial={{ scale: 0.95 }} animate={{ scale: 1 }}>
                <SvPanel glow pad={0} style={{ background: `linear-gradient(180deg, ${sv.bg2}, ${sv.bg1})` }}>
                    <div style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 18 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                            <IcoTv size={22} color={sv.cyan} />
                            <h2
                                id="disc-episodes-title"
                                style={{
                                    fontFamily: sv.display,
                                    fontWeight: 700,
                                    fontSize: 18,
                                    letterSpacing: '0.2em',
                                    textTransform: 'uppercase',
                                    color: sv.cyanHi,
                                    margin: 0,
                                }}
                            >
                                Episodes on disc
                            </h2>
                        </div>
                        <p style={{ fontFamily: sv.mono, fontSize: 12, color: sv.inkDim, margin: 0, lineHeight: 1.6 }}>
                            Enter what&apos;s printed on {job.detected_title ? `this ${job.detected_title} disc` : 'the disc'}.
                            Tracks are then matched only to these episodes. Tracks already matched keep their match.
                        </p>

                        <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end' }}>
                            <label style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                <SvLabel size={10}>Season</SvLabel>
                                <input
                                    type="number"
                                    min={0}
                                    max={99}
                                    value={season}
                                    disabled={!seasonEditable}
                                    onChange={(e) => setSeason(e.target.value)}
                                    aria-label="Season"
                                    title={seasonEditable ? '0 is specials' : 'The season can be changed while ripping or in review'}
                                    style={inputStyle}
                                />
                            </label>
                            {!hasList && (
                                <>
                                    <label style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                        <SvLabel size={10}>First episode</SvLabel>
                                        <input
                                            type="number"
                                            min={0}
                                            max={999}
                                            value={first}
                                            onChange={(e) => setFirst(e.target.value)}
                                            aria-label="First episode"
                                            autoFocus
                                            style={inputStyle}
                                        />
                                    </label>
                                    <label style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                        <SvLabel size={10}>Last episode</SvLabel>
                                        <input
                                            type="number"
                                            min={0}
                                            max={999}
                                            value={last}
                                            onChange={(e) => setLast(e.target.value)}
                                            aria-label="Last episode"
                                            placeholder={first || undefined}
                                            style={inputStyle}
                                        />
                                    </label>
                                </>
                            )}
                        </div>

                        {hasList && seasonFirst && seasonLast && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                                <label style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                    <SvLabel size={10}>First episode</SvLabel>
                                    <select
                                        value={firstValue}
                                        onChange={(e) => setFirst(e.target.value)}
                                        aria-label="First episode"
                                        data-testid="disc-episodes-first"
                                        autoFocus
                                        style={selectStyle}
                                    >
                                        <option value="">{`Pick one · season starts at ${epLabel(seasonFirst)}`}</option>
                                        {episodes.map((e) => (
                                            <option key={e.episode_number} value={String(e.episode_number)}>
                                                {optionLabel(e)}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <label style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                    <SvLabel size={10}>Last episode</SvLabel>
                                    <select
                                        value={lastValue}
                                        onChange={(e) => setLast(e.target.value)}
                                        aria-label="Last episode"
                                        data-testid="disc-episodes-last"
                                        style={selectStyle}
                                    >
                                        <option value="">
                                            {firstEpisode
                                                ? `Same as first · ${epLabel(firstEpisode)}`
                                                : `Pick one · season ends at ${epLabel(seasonLast)}`}
                                        </option>
                                        {lastChoices.map((e) => (
                                            <option key={e.episode_number} value={String(e.episode_number)}>
                                                {optionLabel(e)}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            </div>
                        )}

                        {seasonHint && (
                            <p
                                data-testid="disc-episodes-season-hint"
                                style={{ fontFamily: sv.mono, fontSize: 11, color: sv.inkDim, margin: 0, lineHeight: 1.5 }}
                            >
                                {seasonHint}
                            </p>
                        )}

                        {error && (
                            <p role="alert" data-testid="disc-episodes-error" style={{ fontFamily: sv.mono, fontSize: 12, color: sv.red, margin: 0 }}>
                                {error}
                            </p>
                        )}

                        <div style={{ height: 1, background: sv.line }} />

                        <div style={{ display: 'flex', gap: 12 }}>
                            <button type="button" onClick={onClose} disabled={saving} style={buttonStyle(sv.inkDim, false)}>
                                Cancel
                            </button>
                            {current && (
                                <button
                                    type="button"
                                    onClick={() => void clear()}
                                    disabled={saving}
                                    data-testid="disc-episodes-clear"
                                    style={buttonStyle(sv.magenta, false)}
                                >
                                    Clear
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => void save()}
                                disabled={saving}
                                data-testid="disc-episodes-save"
                                style={buttonStyle(sv.cyan, true)}
                            >
                                Save
                            </button>
                        </div>
                    </div>
                </SvPanel>
            </motion.div>
        </motion.div>
    );
}
