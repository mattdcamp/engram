import type { Comparison, MediaFacts } from '../api/queries';
import { bytes, shortDate } from '../dashboard/discPhase';
import { clock, plural } from '../format';

/** The one line shown for a track already in the library: what this rip is, next to the copy there. */
export function verdictText(c: Comparison): string {
    switch (c.verdict) {
        case 'different':
            return 'Different length: probably a different cut';
        case 'same':
            return 'Same quality';
        case 'better':
            if (c.basis === 'resolution') return 'This rip is higher resolution';
            if (c.basis === 'hdr') return 'This rip has HDR';
            return 'Same resolution, this rip is bigger';
        case 'worse':
            if (c.basis === 'resolution') return 'This rip is lower resolution';
            if (c.basis === 'hdr') return 'The library copy has HDR';
            return 'Same resolution, this rip is smaller';
        default:
            if (!c.complete) return 'Reading the library copy…';
            return c.library.probed ? "Can't compare these two" : "Can't compare: the library copy couldn't be read";
    }
}

/** Good, warn or bad: a better rip is good news, a worse one a warning, another cut a stop sign. */
export function verdictTone(c: Comparison): string {
    switch (c.verdict) {
        case 'better':
            return 'text-good';
        case 'worse':
            return 'text-warn';
        case 'different':
            return 'text-bad';
        default:
            return 'text-muted';
    }
}

const CODECS: Record<string, string> = {
    hevc: 'HEVC',
    h264: 'H.264',
    av1: 'AV1',
    vc1: 'VC-1',
    mpeg2video: 'MPEG-2',
    mpeg4: 'MPEG-4',
    vp9: 'VP9',
    truehd: 'TrueHD',
    eac3: 'E-AC-3',
    ac3: 'AC-3',
    dts: 'DTS',
    aac: 'AAC',
    flac: 'FLAC',
    opus: 'Opus',
    mp3: 'MP3',
    pcm_bluray: 'PCM',
    pcm_s16le: 'PCM',
    pcm_s24le: 'PCM',
};

export const codecName = (codec: string | null | undefined) => (codec ? (CODECS[codec] ?? codec.toUpperCase()) : null);

function channels(n: number | null | undefined): string | null {
    if (!n) return null;
    if (n === 1) return 'mono';
    if (n === 2) return 'stereo';
    if (n === 6) return '5.1';
    if (n === 8) return '7.1';
    return `${n} ch`;
}

const DASH = '–';

function resolution(f: MediaFacts): string {
    if (f.width && f.height) return `${f.width}×${f.height}${f.resolution ? ` · ${f.resolution}` : ''}`;
    return f.resolution ?? DASH;
}

function hdr(f: MediaFacts): string {
    return f.hdr ?? (f.probed ? 'SDR' : DASH);
}

function audio(f: MediaFacts): string {
    const main = [codecName(f.audio_codec), channels(f.audio_channels)].filter(Boolean).join(' ');
    const count = f.audio_tracks ? plural(f.audio_tracks, 'track') : '';
    return [main, count].filter(Boolean).join(' · ') || DASH;
}

type Fact = Comparison['differences'][number];

export interface Row {
    label: string;
    library: string;
    rip: string;
    differs: boolean;
}

/** The two columns, row by row; rows nothing is known about on either side are left out. */
export function compareRows(c: Comparison): Row[] {
    const row = (label: string, fact: Fact | null, show: (f: MediaFacts) => string): Row => ({
        label,
        library: show(c.library),
        rip: show(c.rip),
        differs: fact != null && c.differences.includes(fact),
    });
    const rows = [
        row('Resolution', 'resolution', resolution),
        row('HDR', 'hdr', hdr),
        row('Video', 'video_codec', (f) => codecName(f.video_codec) ?? DASH),
        row('Length', 'duration', (f) => (f.duration_seconds ? clock(f.duration_seconds) : DASH)),
        row('Size', 'size', (f) => (f.size_bytes ? bytes(f.size_bytes) : DASH)),
        row('Audio', 'audio', audio),
        row('Subtitles', 'subtitles', (f) => (f.subtitle_tracks != null ? String(f.subtitle_tracks) : DASH)),
        row('Modified', null, (f) => shortDate(f.modified_at) ?? DASH),
    ];
    return rows.filter((r) => r.library !== DASH || r.rip !== DASH);
}

/** "720p → 1080p": the fact behind the verdict, library first, for the collapsed line. */
export function verdictDetail(c: Comparison): string | null {
    const pair = (a: string | null, b: string | null) => (a && b && a !== b ? `${a} → ${b}` : null);
    switch (c.basis) {
        case 'resolution':
            return pair(c.library.resolution ?? resolution(c.library), c.rip.resolution ?? resolution(c.rip));
        case 'hdr':
            return pair(hdr(c.library), hdr(c.rip));
        case 'size':
            return pair(c.library.size_bytes ? bytes(c.library.size_bytes) : null, c.rip.size_bytes ? bytes(c.rip.size_bytes) : null);
        case 'duration':
            return pair(
                c.library.duration_seconds ? clock(c.library.duration_seconds) : null,
                c.rip.duration_seconds ? clock(c.rip.duration_seconds) : null,
            );
        default:
            return null;
    }
}
