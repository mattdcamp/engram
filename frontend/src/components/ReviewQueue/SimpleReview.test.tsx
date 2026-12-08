import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { DiscTitle } from '../../types';
import { assignmentsByCode, collidingCodes } from './coverage';
import { SimpleReview } from './SimpleReview';
import type { RosterEpisode } from './types';

const title = (id: number, extra: Partial<DiscTitle> = {}): DiscTitle =>
    ({
        id,
        job_id: 1,
        title_index: id,
        duration_seconds: 1320,
        file_size_bytes: 1_000_000,
        chapter_count: 5,
        is_selected: true,
        output_filename: `Show_t0${id}.mkv`,
        matched_episode: null,
        match_confidence: 0,
        state: 'review',
        ...extra,
    }) as DiscTitle;

const roster: RosterEpisode[] = [
    { episode_code: 'S01E01', episode_number: 1, name: 'Pilot' },
    { episode_code: 'S01E02', episode_number: 2, name: 'Top Banana' },
];

const titles = [
    title(1, { state: 'matched', matched_episode: 'S01E01', match_confidence: 0.93 }),
    title(2),
    title(3, { state: 'skipped', output_filename: null }),
    title(4, { state: 'completed', matched_episode: 'S01E05' }),
];

function renderList(
    selections: Record<number, string>,
    props: Partial<ComponentProps<typeof SimpleReview>> = {},
) {
    const onAssign = vi.fn();
    const onAction = vi.fn();
    const onToggleDetails = vi.fn();
    render(
        <SimpleReview
            jobId={1}
            titles={titles}
            selections={selections}
            collisions={collidingCodes(selections)}
            holders={assignmentsByCode(selections)}
            titleIndexById={{ 1: 1, 2: 2, 3: 3, 4: 4 }}
            episodes={roster}
            season={1}
            disabled={false}
            openDetailsId={null}
            onToggleDetails={onToggleDetails}
            detailSlot={() => {}}
            onAssign={onAssign}
            onAction={onAction}
            {...props}
        />,
    );
    return { onAssign, onAction, onToggleDetails };
}

const rows = () => screen.getAllByTestId('simple-row');

describe('SimpleReview', () => {
    it('lists the ripped tracks only, and says how many there are', () => {
        renderList({ 1: 'S01E01' });

        expect(rows()).toHaveLength(2);
        expect(screen.getByText(/ripped tracks \[2\]/i)).toBeInTheDocument();
        expect(within(rows()[0]).getByText('Show_t01.mkv')).toBeInTheDocument();
        expect(within(rows()[1]).getByText('Show_t02.mkv')).toBeInTheDocument();
        // The track that was never ripped has no row and no picker.
        expect(screen.queryByText('Title 3')).not.toBeInTheDocument();
        expect(screen.getAllByRole('combobox')).toHaveLength(2);
    });

    it('shows what is chosen and what still needs a choice', () => {
        renderList({ 1: 'S01E01' });

        expect(rows()[0]).toHaveAttribute('data-status', 'done');
        expect(screen.getByRole('combobox', { name: 'Choice for title 1' })).toHaveValue('S01E01');
        expect(within(rows()[0]).getByText('93%')).toBeInTheDocument();

        expect(rows()[1]).toHaveAttribute('data-status', 'todo');
        expect(screen.getByRole('combobox', { name: 'Choice for title 2' })).toHaveValue('');
        expect(within(rows()[1]).getByTestId('simple-row-status')).toHaveTextContent(/choose/i);
        expect(within(rows()[0]).getByTestId('simple-row-status')).toHaveAttribute('title', 'Chosen');
    });

    it('stages an episode, an extra, a discard or no choice from the one picker', () => {
        const { onAssign, onAction } = renderList({ 1: 'S01E01' });
        const picker = screen.getByRole('combobox', { name: 'Choice for title 2' });

        fireEvent.change(picker, { target: { value: 'S01E02' } });
        expect(onAssign).toHaveBeenCalledWith(2, 'S01E02');

        fireEvent.change(picker, { target: { value: 'extra' } });
        expect(onAction).toHaveBeenCalledWith(2, 'extra');

        fireEvent.change(picker, { target: { value: 'discard' } });
        expect(onAction).toHaveBeenCalledWith(2, 'discard');

        fireEvent.change(screen.getByRole('combobox', { name: 'Choice for title 1' }), { target: { value: '' } });
        expect(onAction).toHaveBeenCalledWith(1, 'skip');
    });

    it('shows a staged discard in the picker', () => {
        renderList({ 1: 'S01E01', 2: 'skip' });
        expect(screen.getByRole('combobox', { name: 'Choice for title 2' })).toHaveValue('discard');
        expect(rows()[1]).toHaveAttribute('data-status', 'done');
    });

    it('flags two tracks given the same episode, on both rows', () => {
        renderList({ 1: 'S01E01', 2: 'S01E01' });

        expect(rows()[0]).toHaveAttribute('data-status', 'conflict');
        expect(rows()[1]).toHaveAttribute('data-status', 'conflict');
        expect(within(rows()[0]).getByRole('alert')).toHaveTextContent('Also chosen for #2');
        expect(within(rows()[1]).getByRole('alert')).toHaveTextContent('Also chosen for #1');
        // The picker names the other holder too.
        expect(within(rows()[1]).getByRole('option', { name: 'S01E01 · Pilot (also #1)' })).toBeInTheDocument();
    });

    it('keeps tracks that were not ripped behind a line, and marks them when shown', () => {
        renderList({ 1: 'S01E01' });

        const group = screen.getByTestId('simple-not-ripped');
        const toggle = within(group).getByRole('button', { name: /1 track was not ripped/i });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(within(group).queryByTestId('simple-settled-row')).not.toBeInTheDocument();

        fireEvent.click(toggle);

        const row = within(group).getByTestId('simple-settled-row');
        expect(row).toHaveTextContent('Title 3');
        expect(row).toHaveTextContent(/not ripped/i);
        expect(within(row).queryByRole('combobox')).not.toBeInTheDocument();
    });

    it('lists tracks already handled apart from the ones to decide', () => {
        renderList({ 1: 'S01E01' });

        const group = screen.getByTestId('simple-processed');
        fireEvent.click(within(group).getByRole('button', { name: /1 track already handled/i }));
        expect(within(group).getByTestId('simple-settled-row')).toHaveTextContent('S01E05');
    });

    it('opens a track’s details under its row on request', () => {
        const slot = vi.fn();
        const { onToggleDetails } = renderList({ 1: 'S01E01' }, { openDetailsId: 2, detailSlot: slot });

        expect(within(rows()[1]).getByTestId('title-detail-slot')).toBeInTheDocument();
        expect(within(rows()[0]).queryByTestId('title-detail-slot')).not.toBeInTheDocument();
        expect(slot).toHaveBeenCalledWith(expect.any(HTMLDivElement));

        const closed = screen.getByRole('button', { name: 'Details for title 1' });
        expect(closed).toHaveAttribute('aria-expanded', 'false');
        expect(screen.getByRole('button', { name: 'Details for title 2' })).toHaveAttribute('aria-expanded', 'true');
        fireEvent.click(closed);
        expect(onToggleDetails).toHaveBeenCalledWith(1);
    });

    describe('a track whose rip stopped part-way', () => {
        const stalled = title(2, {
            output_filename: null,
            match_details: JSON.stringify({
                error: 'rip_stalled',
                message: 'Ripping stalled — no progress; the disc may be dirty or damaged.',
                rerip_eligible: true,
                rerip_attempts: 0,
            }),
        });
        const withStalled = [titles[0], stalled, titles[2], titles[3]];

        it('says it did not rip, in the list and on its row', () => {
            renderList({ 1: 'S01E01' }, { titles: withStalled });

            expect(screen.getByTestId('simple-rip-failed-count')).toHaveTextContent('1 did not rip');
            const row = rows()[1];
            expect(row).toHaveAttribute('data-rip-failed', 'true');
            expect(within(row).getByTestId('simple-row-status')).toHaveTextContent('Did not rip');
            expect(within(row).getByTestId('simple-rip-failed')).toHaveTextContent(/ripping stalled/i);
            expect(within(row).getByTestId('simple-rip-failed')).toHaveTextContent(/nothing was saved/i);
            expect(within(row).getByTestId('rerip-button')).toBeInTheDocument();
        });

        it('offers to leave it out, not an episode it has no file for', () => {
            const { onAction, onAssign } = renderList({ 1: 'S01E01' }, { titles: withStalled });

            const picker = within(rows()[1]).getByLabelText('Choice for title 2');
            const offered = within(picker)
                .getAllByRole('option')
                .map((option) => option.textContent);
            expect(offered).toEqual(['Choose…', 'Leave this track out (it will be missing)']);

            fireEvent.change(picker, { target: { value: 'discard' } });
            expect(onAction).toHaveBeenCalledWith(2, 'discard');
            expect(onAssign).not.toHaveBeenCalled();
        });

        it('reads as settled once it is left out', () => {
            renderList({ 1: 'S01E01', 2: 'skip' }, { titles: withStalled });

            expect(within(rows()[1]).getByTestId('simple-row-status')).toHaveTextContent('✓');
        });

        it('leaves a ripped track’s row as it was', () => {
            renderList({ 1: 'S01E01' });

            expect(screen.queryByTestId('simple-rip-failed-count')).not.toBeInTheDocument();
            expect(rows()[1]).not.toHaveAttribute('data-rip-failed');
            expect(screen.queryByTestId('simple-rip-failed')).not.toBeInTheDocument();
        });
    });

    describe('a track that failed outright', () => {
        const failed = title(5, {
            state: 'failed',
            output_filename: null,
            match_details: JSON.stringify({ reason: 'Ripping ended with no output file' }),
        });
        const discarded = title(6, { state: 'failed', matched_episode: 'skip' });

        it('is shown under the list with the reason, without being asked about', () => {
            renderList({ 1: 'S01E01' }, { titles: [...titles, failed] });

            expect(rows()).toHaveLength(2);
            const section = screen.getByTestId('simple-failed');
            expect(section).toHaveTextContent('Failed [1]');
            expect(within(section).getByTestId('simple-failed-row')).toHaveTextContent(
                /ripping ended with no output file\. nothing was saved/i,
            );
        });

        it('does not count a track the user discarded as a failure', () => {
            renderList({ 1: 'S01E01' }, { titles: [...titles, discarded] });

            expect(screen.queryByTestId('simple-failed')).not.toBeInTheDocument();
            const handled = screen.getByTestId('simple-processed');
            expect(handled).toHaveTextContent('2 tracks already handled');
            fireEvent.click(within(handled).getByRole('button'));
            expect(handled).toHaveTextContent('Discarded');
        });
    });

    describe('the season list', () => {
        const season: RosterEpisode[] = [
            { episode_code: 'S01E01', episode_number: 1, name: 'Pilot' },
            { episode_code: 'S01E02', episode_number: 2, name: 'Top Banana' },
            {
                episode_code: 'S01E03',
                episode_number: 3,
                name: 'Bringing Up Buster',
                filed_by: [{ job_id: 7, disc_number: 2, volume_label: 'SHOW_S1_D2' }],
            },
            { episode_code: 'S01E05', episode_number: 5, name: 'Charity Drive' },
        ];
        const seasonRows = () => screen.getAllByTestId('simple-season-row');

        it('shows every episode of the season with who has it', () => {
            renderList({ 1: 'S01E01' }, { episodes: season });

            expect(seasonRows()).toHaveLength(4);
            expect(seasonRows()[0]).toHaveAttribute('data-status', 'here');
            expect(seasonRows()[0]).toHaveTextContent('S01E01');
            expect(seasonRows()[0]).toHaveTextContent('Pilot');
            expect(seasonRows()[0]).toHaveTextContent('Track #1');

            expect(seasonRows()[1]).toHaveAttribute('data-status', 'open');
            expect(seasonRows()[1]).toHaveTextContent('Unclaimed');

            // Filed by another disc, and filed by a track of this one.
            expect(seasonRows()[2]).toHaveAttribute('data-status', 'filed');
            expect(seasonRows()[2]).toHaveTextContent('In library · disc 2');
            expect(seasonRows()[3]).toHaveAttribute('data-status', 'filed');
            expect(seasonRows()[3]).toHaveTextContent('In library · track #4');

            expect(screen.getByTestId('simple-season-summary')).toHaveTextContent(
                'Season 1 episodes [4] — 2 in library · 1 on this disc · 1 unclaimed',
            );
        });

        it('says in the picker that an episode is already in the library', () => {
            renderList({ 1: 'S01E01' }, { episodes: season });

            const picker = screen.getByRole('combobox', { name: 'Choice for title 2' });
            expect(
                within(picker).getByRole('option', { name: 'S01E03 · Bringing Up Buster (in library, disc 2)' }),
            ).toBeInTheDocument();
        });

        it('warns when a track is set to an episode another disc already filed', () => {
            renderList({ 1: 'S01E01', 2: 'S01E03' }, { episodes: season });

            expect(seasonRows()[2]).toHaveAttribute('data-status', 'again');
            expect(seasonRows()[2]).toHaveTextContent('Track #2 · already in library (disc 2)');
        });

        it('can be folded away', () => {
            renderList({ 1: 'S01E01' }, { episodes: season });

            fireEvent.click(screen.getByRole('button', { name: /season 1 episodes/i }));

            expect(screen.queryByTestId('simple-season-row')).not.toBeInTheDocument();
            expect(screen.getByTestId('simple-season-summary')).toBeInTheDocument();
        });

        it('is left out when the season has no episode list', () => {
            renderList({ 1: 'S01E01' }, { episodes: [] });

            expect(screen.queryByTestId('simple-season')).not.toBeInTheDocument();
        });
    });

    it('freezes the pickers while a save is in flight', () => {
        renderList({ 1: 'S01E01' }, { disabled: true });
        for (const picker of screen.getAllByRole('combobox')) expect(picker).toBeDisabled();
    });

    it('says so when no ripped track is waiting', () => {
        renderList({}, { titles: [title(3, { state: 'skipped' })] });
        expect(screen.getByText(/no ripped track is waiting/i)).toBeInTheDocument();
        expect(screen.queryByTestId('simple-row')).not.toBeInTheDocument();
    });
});
