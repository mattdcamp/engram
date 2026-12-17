import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { titlesKey, type Title } from '../api/queries';
import { title as makeTitle } from '../dashboard/testing';
import { priorRipNote } from './priorRips';
import { ReviewTrackFacts, TrackFacts } from './TrackFacts';

const title = (extra: Partial<Title>) => makeTitle({ chapter_count: 0, ...extra }) as Title;

describe('track facts', () => {
    it('draws nothing when there is nothing to say', () => {
        const { container } = render(<TrackFacts title={title({ state: 'pending' })} />);
        expect(container).toBeEmptyDOMElement();
    });

    it('before the rip: a box per audio language, the version marker, chapters, playlist and earlier rips', () => {
        render(
            <TrackFacts
                title={title({
                    id: 3,
                    state: 'pending',
                    audio_languages: ['en', 'fr'],
                    version_role: 'original',
                    chapter_count: 12,
                    source_filename: '00800.mpls',
                    ripped_before: [
                        { job_id: 9, outcome: 'skipped' },
                        { job_id: 4, outcome: 'filed', filed_as: 'S01E03' },
                    ],
                })}
            />,
        );
        const languages = screen.getByTestId('track-languages-3');
        expect(languages).toHaveTextContent('Audio: English, French');
        expect(languages.querySelectorAll('[aria-hidden="true"]')).toHaveLength(2);
        expect(screen.getByTestId('track-version-3')).toHaveTextContent('Likely original');
        expect(screen.getByTestId('track-chapters-3')).toHaveTextContent('12 chapters');
        expect(screen.getByTestId('track-source-3')).toHaveTextContent('00800.mpls');
        const before = screen.getByTestId('track-before-3');
        expect(before).toHaveTextContent('Earlier rips: in the library as S01E03 (job 4) and 1 more');
        expect(before).toHaveAttribute('data-tone', 'library');
    });

    it('marks a guessed original as probable, in the muted tone, and the others as alternates', () => {
        render(
            <>
                <TrackFacts title={title({ id: 5, state: 'pending', version_role: 'probable_original' })} />
                <TrackFacts title={title({ id: 6, state: 'pending', version_role: 'alternate', alternate_of: 0 })} />
            </>,
        );
        const guess = screen.getByTestId('track-version-5');
        expect(guess).toHaveTextContent('Probably original');
        expect(guess).toHaveAttribute('data-role', 'probable_original');
        expect(guess.getAttribute('title')).toMatch(/guess/i);
        expect(guess.className).not.toMatch(/text-good/);
        expect(screen.getByTestId('track-version-6')).toHaveTextContent('Alt version');
    });

    it('once ripped on the dashboard, keeps only languages and version', () => {
        render(
            <TrackFacts
                title={title({
                    id: 5,
                    state: 'completed',
                    audio_languages: ['de'],
                    version_role: 'alternate',
                    alternate_of: 2,
                    chapter_count: 12,
                    source_filename: '00801.mpls',
                    ripped_before: [{ job_id: 9, outcome: 'skipped' }],
                })}
            />,
        );
        expect(screen.getByTestId('track-version-5')).toHaveTextContent('Alt version');
        expect(screen.getByTestId('track-version-5')).toHaveAttribute('title', expect.stringContaining('of title 2'));
        expect(screen.queryByTestId('track-chapters-5')).toBeNull();
        expect(screen.queryByTestId('track-source-5')).toBeNull();
        expect(screen.queryByTestId('track-before-5')).toBeNull();
    });

    it('leaves earlier rips out when the dashboard already says the track is in the library', () => {
        render(
            <TrackFacts
                title={title({
                    id: 6,
                    state: 'skipped',
                    match_details: JSON.stringify({ already_in_library: { episode: 'S01E01', job_id: 4 } }),
                    ripped_before: [{ job_id: 4, outcome: 'filed', filed_as: 'S01E01' }],
                })}
            />,
        );
        expect(screen.queryByTestId('track-before-6')).toBeNull();
    });

    it('reads a review row’s track from the disc’s track list', () => {
        const queryClient = new QueryClient();
        queryClient.setQueryData(titlesKey(1), [
            title({ id: 10, state: 'review', chapter_count: 24, audio_languages: ['ja'] }),
            title({ id: 11, state: 'review', chapter_count: 3 }),
        ]);
        render(
            <QueryClientProvider client={queryClient}>
                <ReviewTrackFacts jobId={1} titleId={10} />
            </QueryClientProvider>,
        );
        expect(screen.getByTestId('track-chapters-10')).toHaveTextContent('24 chapters');
        expect(screen.getByTestId('track-languages-10')).toHaveTextContent('JA');
        expect(screen.queryByTestId('track-chapters-11')).toBeNull();
    });
});

describe('earlier rips note', () => {
    it('is nothing for a track never ripped before', () => {
        expect(priorRipNote([])).toBeNull();
        expect(priorRipNote(undefined)).toBeNull();
    });

    it('speaks of the newest rip when none reached the library, and marks a failed one', () => {
        expect(priorRipNote([{ job_id: 8, outcome: 'did_not_rip' }])).toMatchObject({
            text: 'did not rip (read error or stall) (job 8)',
            tone: 'failed',
        });
        expect(priorRipNote([{ job_id: 8, outcome: 'discarded' }, { job_id: 2, outcome: 'unfinished' }])).toEqual({
            text: 'ripped, then discarded (job 8) and 1 more',
            tone: 'other',
            detail: 'Job 8: ripped, then discarded\nJob 2: not added (job cancelled or failed)',
        });
    });
});
