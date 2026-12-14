import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { playLinkQuery, type PlayLink } from '../api/player';
import { previewInfoQuery, type PreviewInfo } from '../api/preview';
import { TrackPreview } from './TrackPreview';

const JOB = 4;
const TITLE = 17;

const info: PreviewInfo = {
    duration_seconds: 2640.5,
    width: 1920,
    height: 1080,
    can_preview: true,
    reason: null,
    version: 'abc123',
    chapters: [
        { index: 0, start_seconds: 0, title: 'Chapter 01' },
        { index: 1, start_seconds: 95.5, title: 'Chapter 02' },
        { index: 2, start_seconds: 900, title: null },
    ],
};

const link: PlayLink = {
    available: true,
    stream_url: `https://rips.example.org/api/jobs/${JOB}/titles/${TITLE}/media?token=t`,
    playlist_url: `https://rips.example.org/api/jobs/${JOB}/titles/${TITLE}/playlist.m3u?token=t`,
    expires_at: '2026-12-14T06:00:00Z',
    detail: null,
};

function renderPreview(data: PreviewInfo = info) {
    const queryClient = new QueryClient();
    queryClient.setQueryData(previewInfoQuery(JOB, TITLE).queryKey, data);
    queryClient.setQueryData(playLinkQuery(JOB, TITLE).queryKey, link);
    return render(
        <QueryClientProvider client={queryClient}>
            <TrackPreview jobId={JOB} titleId={TITLE} durationSeconds={2640} />
        </QueryClientProvider>,
    );
}

const pendingFrame = (container: HTMLElement) =>
    container.querySelector<HTMLImageElement>('img[data-frame="pending"]');
const frameParams = (container: HTMLElement) => new URL(pendingFrame(container)!.src).searchParams;
const slider = () => screen.getByRole('slider', { name: 'Position in track' });
const video = (container: HTMLElement) => container.querySelector('video');

describe('TrackPreview', () => {
    // jsdom has no media playback; the component calls these when a stream is dropped.
    let load: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
        vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
        load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    });
    afterEach(() => {
        cleanup(); // unmount (and drop any stream) while the stubs are still in place
        vi.restoreAllMocks();
    });

    it('asks for the still at the start, sized and versioned', () => {
        const { container } = renderPreview();
        const url = new URL(pendingFrame(container)!.src);
        expect(url.pathname).toBe(`/api/jobs/${JOB}/titles/${TITLE}/preview/frame`);
        expect(url.searchParams.get('t')).toBe('0');
        expect(url.searchParams.get('w')).toBe('640');
        expect(url.searchParams.get('v')).toBe('abc123');
        expect(screen.getByText('0:00')).toBeInTheDocument();
    });

    it('follows the scrub position with the still it asks for', async () => {
        const { container } = renderPreview();
        fireEvent.change(slider(), { target: { value: '600' } });
        expect(screen.getByText('10:00')).toBeInTheDocument();
        await waitFor(() => expect(frameParams(container).get('t')).toBe('600'));

        fireEvent.change(slider(), { target: { value: '1233' } });
        // Snapped to the server's 2 s grid, so nearby positions share a cached still.
        await waitFor(() => expect(frameParams(container).get('t')).toBe('1234'));
    });

    it('keeps showing the previous still until the new one loads', async () => {
        const { container } = renderPreview();
        fireEvent.load(pendingFrame(container)!);
        const shown = () => container.querySelector<HTMLImageElement>('img[data-frame="shown"]')!;
        const first = shown().src;
        expect(new URL(first).searchParams.get('t')).toBe('0');

        fireEvent.change(slider(), { target: { value: '300' } });
        await waitFor(() => expect(frameParams(container).get('t')).toBe('300'));
        expect(shown().src).toBe(first);

        fireEvent.load(pendingFrame(container)!);
        expect(new URL(shown().src).searchParams.get('t')).toBe('300');
    });

    it('steps with the arrow keys and jumps with Home and End', async () => {
        renderPreview();
        fireEvent.keyDown(slider(), { key: 'ArrowRight' });
        expect(slider()).toHaveValue('10');
        fireEvent.keyDown(slider(), { key: 'ArrowRight', shiftKey: true });
        expect(slider()).toHaveValue('70');
        fireEvent.keyDown(slider(), { key: 'End' });
        expect(slider()).toHaveValue('2639');
        fireEvent.keyDown(slider(), { key: 'Home' });
        expect(slider()).toHaveValue('0');
    });

    it('jumps between chapters', async () => {
        const { container } = renderPreview();
        expect(container.querySelectorAll('[data-chapter]')).toHaveLength(2);
        expect(screen.getByRole('button', { name: 'Previous chapter' })).toBeDisabled();

        fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
        expect(screen.getByText('1:36')).toBeInTheDocument();
        await waitFor(() => expect(frameParams(container).get('t')).toBe('96'));

        fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
        expect(screen.getByText('15:00')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Next chapter' })).toBeDisabled();

        fireEvent.click(screen.getByRole('button', { name: 'Previous chapter' }));
        expect(screen.getByText('1:36')).toBeInTheDocument();
    });

    it('plays muted from the current position, then pauses back to stills', async () => {
        const { container } = renderPreview();
        fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));

        const v = video(container)!;
        expect(v).not.toBeNull();
        const src = new URL(v.src);
        expect(src.pathname).toBe(`/api/jobs/${JOB}/titles/${TITLE}/preview/stream`);
        expect(src.searchParams.get('start')).toBe('95.5');
        expect(v.muted).toBe(true);
        expect(v.autoplay).toBe(true);
        expect(v).toHaveAttribute('playsinline');
        expect(pendingFrame(container)).toBeNull();

        // 30 s into the stream is 95.5 + 30 into the track.
        Object.defineProperty(v, 'currentTime', { value: 30, configurable: true });
        fireEvent.timeUpdate(v);
        expect(screen.getByText('2:06')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
        expect(video(container)).toBeNull();
        // The dropped <video> lets go of its source, so the server's transcode stops.
        expect(v).not.toHaveAttribute('src');
        expect(load).toHaveBeenCalled();
        await waitFor(() => expect(frameParams(container).get('t')).toBe('126'));
        expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    });

    it('unmutes on request and starts muted again on the next play', () => {
        const { container } = renderPreview();
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
        fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
        expect(video(container)!.muted).toBe(false);

        fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
        expect(video(container)!.muted).toBe(true);
        expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument();
    });

    it('restarts the stream where the bar was scrubbed to while playing', async () => {
        const { container } = renderPreview();
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
        expect(new URL(video(container)!.src).searchParams.get('start')).toBe('0');

        fireEvent.change(slider(), { target: { value: '1200' } });
        // Stills while the bar moves, then one new stream once it settles.
        expect(video(container)).toBeNull();
        await waitFor(() => expect(new URL(video(container)!.src).searchParams.get('start')).toBe('1200'));
    });

    it('jumping a chapter while playing restarts the stream there at once', () => {
        const { container } = renderPreview();
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
        fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
        expect(new URL(video(container)!.src).searchParams.get('start')).toBe('95.5');
    });

    it('going back to the chapter the stream started at restarts it there', () => {
        const { container } = renderPreview();
        fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
        const first = video(container)!;
        Object.defineProperty(first, 'currentTime', { value: 100, configurable: true });
        fireEvent.timeUpdate(first);
        fireEvent.click(screen.getByRole('button', { name: 'Previous chapter' }));
        const again = video(container)!;
        expect(again).not.toBe(first);
        expect(new URL(again.src).searchParams.get('start')).toBe('95.5');
        expect(screen.getByText('1:36')).toBeInTheDocument();
    });

    it("says when a track can't be previewed, with the server's reason", () => {
        const { container } = renderPreview({
            ...info,
            can_preview: false,
            reason: 'FFmpeg is not installed or could not be found.',
        });
        expect(screen.getByText("Can't preview this track")).toBeInTheDocument();
        expect(screen.getByText('FFmpeg is not installed or could not be found.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Play' })).toBeNull();
        expect(pendingFrame(container)).toBeNull();
        // The file is there, so a media player can still have it.
        expect(screen.getByTestId('player-open')).toBeInTheDocument();
    });

    it('offers Open in player and Copy stream URL under the controls', () => {
        renderPreview();
        expect(screen.getByRole('button', { name: /Open in player/ })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Copy stream URL' })).toBeInTheDocument();
        expect(screen.getByText(/A link works for 12 hours\./)).toBeInTheDocument();
    });

    it('shows a playback failure and returns to stills', () => {
        const { container } = renderPreview();
        fireEvent.click(screen.getByRole('button', { name: 'Play' }));
        fireEvent.error(video(container)!);
        expect(video(container)).toBeNull();
        expect(screen.getByRole('alert')).toHaveTextContent("Couldn't play this track");
    });
});
