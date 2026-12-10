import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TitleList } from './TitleList';
import type { DiscTitle } from '../../types';

function makeTitle(overrides: Partial<DiscTitle> = {}): DiscTitle {
    return {
        id: 1,
        job_id: 1,
        title_index: 1,
        duration_seconds: 1320,
        file_size_bytes: 1_000_000,
        chapter_count: 5,
        is_selected: true,
        output_filename: null,
        matched_episode: null,
        match_confidence: 0,
        state: 'review',
        ...overrides,
    };
}

function renderList(titles: DiscTitle[]) {
    return render(
        <TitleList
            titles={titles}
            selectedTitleId={titles[0]?.id ?? null}
            selections={{}}
            collisions={new Set()}
            episodeName={() => ''}
            onSelect={vi.fn()}
            selectedIds={new Set()}
            onToggleSelect={vi.fn()}
        />,
    );
}

describe('TitleList: tracks that were never ripped', () => {
    it('does not ask for a review of a skipped track', () => {
        renderList([makeTitle({ id: 1 }), makeTitle({ id: 2, title_index: 2, state: 'skipped' })]);

        const ripped = document.querySelector<HTMLElement>('[data-title-row="1"]')!;
        const skipped = document.querySelector<HTMLElement>('[data-title-row="2"]')!;
        expect(ripped).toHaveTextContent('needs review');
        expect(skipped).toHaveTextContent('skipped, not ripped');
        expect(skipped).not.toHaveTextContent('needs review');
        expect(skipped).toHaveStyle({ opacity: '0.55' });
        expect(ripped.style.opacity).toBe('');
    });
});

describe('TitleList: organize failure (#563)', () => {
    it('flags a track whose file could not be moved', () => {
        renderList([
            makeTitle({
                match_details: JSON.stringify({
                    error: 'organize_failed',
                    message: "[Errno 13] Permission denied: '/library/tv'",
                }),
            }),
        ]);
        expect(screen.getByText('save failed')).toBeInTheDocument();
    });

    it('keeps the existing file-exists flag distinct', () => {
        renderList([
            makeTitle({
                match_details: JSON.stringify({
                    error: 'file_exists',
                    message: 'File already exists: /library/tv/x.mkv',
                }),
            }),
        ]);
        expect(screen.getByText('file exists')).toBeInTheDocument();
        expect(screen.queryByText('save failed')).not.toBeInTheDocument();
    });

    it('flags nothing for an ordinary unmatched track', () => {
        renderList([makeTitle()]);
        expect(screen.queryByText('save failed')).not.toBeInTheDocument();
        expect(screen.queryByText('file exists')).not.toBeInTheDocument();
    });
});

describe('TitleList: transcription and AI progress', () => {
    it("shows a matching track's whole-file transcription instead of a bare spinner", () => {
        renderList([
            makeTitle({
                state: 'matching',
                activity: { phase: 'transcribing', percent: 64, phase_elapsed_seconds: 95, source: 'matching' },
            }),
        ]);
        const row = document.querySelector<HTMLElement>('[data-title-row="1"]')!;
        expect(row).toHaveTextContent('Transcribing 64% · 1:35');
        expect(row).not.toHaveTextContent('matching…');
    });

    it('shows an AI check on a track that is not matching', () => {
        renderList([
            makeTitle({
                state: 'matched',
                match_confidence: 0.8,
                activity: { phase: 'asking_ai', percent: null, phase_elapsed_seconds: 3, source: 'ai_check' },
            }),
        ]);
        expect(document.querySelector('[data-title-row="1"]')).toHaveTextContent('Asking AI · 0:03');
    });

    it('keeps the plain spinner while matching has nothing slow to report', () => {
        renderList([makeTitle({ state: 'matching' })]);
        expect(document.querySelector('[data-title-row="1"]')).toHaveTextContent('matching…');
        expect(screen.queryByTestId('title-activity')).not.toBeInTheDocument();
    });
});
