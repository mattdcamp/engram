import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ReviewSource, ReviewTrack } from '../api/queries';
import { SourceBadges } from './SourceBadges';
import { sourceTone } from './sources';
import { TrackRow } from './TrackRow';

const dialogue: ReviewSource = {
    key: 'dialogue',
    label: 'Dialogue',
    confidence: 0.72,
    stance: 'agrees',
    summary: 'Best match S01E03',
    details: [
        { label: 'Samples', value: '6 of 10 matched' },
        { label: 'Next best', value: 'S01E04 24%' },
    ],
};
const ai: ReviewSource = {
    key: 'ai',
    label: 'AI',
    confidence: 0.95,
    stance: 'picked',
    summary: 'Suggests S01E03',
    details: [{ label: 'Why', value: 'Niska is named twice.' }],
};
const discdb: ReviewSource = {
    key: 'discdb',
    label: 'DiscDB',
    confidence: null,
    stance: 'disagrees',
    summary: 'Lists S01E04',
    details: [],
};

function badge(name: RegExp) {
    return screen.getByRole('button', { name });
}

describe('SourceBadges', () => {
    it('shows one badge per source, with a percentage only where there is one', () => {
        render(<SourceBadges sources={[ai, dialogue, discdb]} label="Sources" />);
        const list = screen.getByRole('list', { name: 'Sources' });
        expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['AI 95%', 'Dialogue 72%', 'DiscDB≠']);
        expect(badge(/^DiscDB, disagrees/)).toHaveAttribute('aria-expanded', 'false');
    });

    it('tones by confidence: 75% and up good, 50% and up warn, below that bad', () => {
        expect(sourceTone({ ...dialogue, confidence: 0.75 })).toContain('text-good');
        expect(sourceTone({ ...dialogue, confidence: 0.6 })).toContain('text-warn');
        expect(sourceTone({ ...dialogue, confidence: 0.3 })).toContain('text-bad');
        expect(sourceTone(discdb)).toContain('text-warn');
        expect(sourceTone({ ...discdb, stance: 'picked' })).toContain('text-ink');
    });

    it('opens the details on a tap and closes on a second tap', async () => {
        const user = userEvent.setup();
        render(<SourceBadges sources={[dialogue]} label="Sources" />);
        const button = badge(/^Dialogue 72%/);
        await user.click(button);
        expect(button).toHaveAttribute('aria-expanded', 'true');
        const panel = screen.getByRole('group', { name: 'Dialogue details' });
        expect(panel).toHaveTextContent('Agrees');
        expect(panel).toHaveTextContent('Best match S01E03');
        expect(within(panel).getByText('Samples')).toBeInTheDocument();
        expect(within(panel).getByText('6 of 10 matched')).toBeInTheDocument();
        expect(within(panel).getByText('S01E04 24%')).toBeInTheDocument();
        await user.click(button);
        expect(button).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByRole('group')).toBeNull();
    });

    it('closes on Escape and keeps focus on the badge', async () => {
        const user = userEvent.setup();
        render(<SourceBadges sources={[ai]} label="Sources" />);
        const button = badge(/^AI 95%/);
        await user.click(button);
        expect(screen.getByRole('group', { name: 'AI details' })).toHaveTextContent('Niska is named twice.');
        await user.keyboard('{Escape}');
        expect(screen.queryByRole('group')).toBeNull();
        expect(button).toHaveFocus();
        expect(button).toHaveAttribute('aria-expanded', 'false');
    });

    it('closes on a tap outside', async () => {
        const user = userEvent.setup();
        render(
            <div>
                <SourceBadges sources={[ai]} label="Sources" />
                <p>Elsewhere</p>
            </div>,
        );
        await user.click(badge(/^AI 95%/));
        expect(screen.getByRole('group')).toBeInTheDocument();
        await user.click(screen.getByText('Elsewhere'));
        expect(screen.queryByRole('group')).toBeNull();
    });

    it('opens on keyboard focus and on mouse hover, not on a touch hover', async () => {
        const user = userEvent.setup();
        render(<SourceBadges sources={[ai, dialogue]} label="Sources" />);
        await user.tab();
        expect(badge(/^AI 95%/)).toHaveAttribute('aria-expanded', 'true');
        await user.tab();
        expect(badge(/^AI 95%/)).toHaveAttribute('aria-expanded', 'false');
        expect(badge(/^Dialogue 72%/)).toHaveAttribute('aria-expanded', 'true');
        await user.tab();
        expect(screen.queryByRole('group')).toBeNull();

        const wrapper = badge(/^AI 95%/).parentElement as HTMLElement;
        fireEvent.pointerEnter(wrapper, { pointerType: 'touch' });
        expect(screen.queryByRole('group')).toBeNull();
        fireEvent.pointerEnter(wrapper, { pointerType: 'mouse' });
        expect(screen.getByRole('group', { name: 'AI details' })).toBeInTheDocument();
        fireEvent.pointerLeave(wrapper, { pointerType: 'mouse' });
        expect(screen.queryByRole('group')).toBeNull();
    });

    it('renders nothing without sources', () => {
        const { container } = render(<SourceBadges sources={[]} label="Sources" />);
        expect(container).toBeEmptyDOMElement();
    });
});

const track: ReviewTrack = {
    title_id: 101,
    title_index: 1,
    duration_seconds: 2640,
    state: 'review',
    group: 'episodes',
    suggested_action: 'keep',
    reason: { code: 'matched', text: 'Matched S01E03 (72%)', evidence: {} },
    matched_episode: 'S01E03',
    match_confidence: 0.72,
    video_resolution: '1080p',
    is_extra: false,
    sources: [ai, dialogue],
};

describe('TrackRow sources', () => {
    it('shows the track’s source badges beside its length', () => {
        render(
            <ul>
                <TrackRow track={track} control={{ kind: 'none' }} />
            </ul>,
        );
        const list = screen.getByRole('list', { name: "Where track #1's match came from" });
        expect(within(list).getByRole('button', { name: /^AI 95%/ })).toBeInTheDocument();
        expect(within(list).getByRole('button', { name: /^Dialogue 72%/ })).toBeInTheDocument();
    });

    it('shows no badges for a plan kept from before sources existed', () => {
        const old = { ...track } as Partial<ReviewTrack>;
        delete old.sources;
        render(
            <ul>
                <TrackRow track={old as ReviewTrack} control={{ kind: 'none' }} />
            </ul>,
        );
        expect(document.querySelector('[data-sources]')).toBeNull();
    });
});
