import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReIdentifyModal from './ReIdentifyModal';
import { resetShowSeasonsCache } from '../utils/showSeasons';
import type { Job } from '../types';

/** Build a minimal valid Job, overriding only the fields a test cares about. */
function makeJob(overrides: Partial<Job> = {}): Job {
    return {
        id: 1,
        drive_id: 'E:',
        volume_label: 'FRASIER_S1D1',
        content_type: 'tv',
        state: 'review_needed',
        current_speed: '',
        eta_seconds: 0,
        progress_percent: 0,
        current_title: 0,
        total_titles: 0,
        error_message: null,
        detected_title: 'Frasier',
        detected_season: 1,
        ...overrides,
    };
}

const FRASIER_CANDIDATES = JSON.stringify([
    { tmdb_id: 3452, name: 'Frasier', year: '1993', popularity: 75.6 },
    { tmdb_id: 195241, name: 'Frasier', year: '2023', popularity: 5.7 },
]);

describe('ReIdentifyModal quick-pick candidates', () => {
    it('renders a one-click button per same-name candidate when candidates_json has >=2 entries', () => {
        render(
            <ReIdentifyModal
                job={makeJob({ candidates_json: FRASIER_CANDIDATES })}
                onSubmit={vi.fn()}
                onCancel={vi.fn()}
            />,
        );

        // Labels carry the disambiguating year AND the tmdb id.
        expect(screen.getByRole('button', { name: /frasier \(1993\).*#3452/i })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /frasier \(2023\).*#195241/i })).toBeInTheDocument();
    });

    it('submits the chosen candidate tmdb_id with content_type tv and the detected season', async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn();
        render(
            <ReIdentifyModal
                job={makeJob({ candidates_json: FRASIER_CANDIDATES, detected_season: 2 })}
                onSubmit={onSubmit}
                onCancel={vi.fn()}
            />,
        );

        await user.click(screen.getByRole('button', { name: /frasier \(2023\)/i }));

        expect(onSubmit).toHaveBeenCalledTimes(1);
        expect(onSubmit).toHaveBeenCalledWith('Frasier', 'tv', 2, 195241);
    });

    it('sends all seasons, not season 1, when the job has no detected_season', async () => {
        // #874: the old `?? 1` pinned a seasonless disc to S1 references only.
        const user = userEvent.setup();
        const onSubmit = vi.fn();
        render(
            <ReIdentifyModal
                job={makeJob({ candidates_json: FRASIER_CANDIDATES, detected_season: undefined })}
                onSubmit={onSubmit}
                onCancel={vi.fn()}
            />,
        );

        await user.click(screen.getByRole('button', { name: /frasier \(2023\)/i }));

        expect(onSubmit).toHaveBeenCalledWith('Frasier', 'tv', 'all', 195241);
    });

    it('does not render a quick-pick section when candidates_json is absent', () => {
        render(
            <ReIdentifyModal job={makeJob()} onSubmit={vi.fn()} onCancel={vi.fn()} />,
        );

        expect(screen.queryByText(/did you mean/i)).not.toBeInTheDocument();
    });

    it('does not render a quick-pick section when only one candidate is present', () => {
        const single = JSON.stringify([
            { tmdb_id: 3452, name: 'Frasier', year: '1993', popularity: 75.6 },
        ]);
        render(
            <ReIdentifyModal
                job={makeJob({ candidates_json: single })}
                onSubmit={vi.fn()}
                onCancel={vi.fn()}
            />,
        );

        expect(screen.queryByText(/did you mean/i)).not.toBeInTheDocument();
    });

    it('does not crash or render a quick-pick when candidates_json is malformed', () => {
        render(
            <ReIdentifyModal
                job={makeJob({ candidates_json: 'not valid json' })}
                onSubmit={vi.fn()}
                onCancel={vi.fn()}
            />,
        );

        expect(screen.queryByText(/did you mean/i)).not.toBeInTheDocument();
        // The free-text search fallback is still available.
        expect(screen.getByPlaceholderText(/search for correct title/i)).toBeInTheDocument();
    });
});

describe('ReIdentifyModal selection + current identity', () => {
    it('shows the selected result year + tmdb id after picking a search hit, and clears it on manual edit', async () => {
        const user = userEvent.setup();
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({
                ok: true,
                json: async () => ({
                    results: [
                        {
                            tmdb_id: 195241,
                            name: 'Frasier',
                            type: 'tv',
                            year: '2023',
                            poster_path: null,
                            popularity: 5.7,
                        },
                    ],
                }),
            }),
        );
        try {
            render(<ReIdentifyModal job={makeJob()} onSubmit={vi.fn()} onCancel={vi.fn()} />);

            await user.type(
                screen.getByPlaceholderText(/search for correct title/i),
                'frasier',
            );
            // The search is debounced 500ms; findBy polls until the result renders.
            const resultBtn = await screen.findByRole(
                'button',
                { name: /frasier.*tv.*2023/i },
                { timeout: 2000 },
            );
            await user.click(resultBtn);

            expect(screen.getByText(/TMDB #195241/i)).toBeInTheDocument();
            expect(screen.getByText(/\(2023\)/)).toBeInTheDocument();

            // Editing the title manually drops the confirmed-match line.
            await user.clear(screen.getByDisplayValue('Frasier'));
            expect(screen.queryByText(/TMDB #195241/i)).not.toBeInTheDocument();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('shows the current identification when the job has a committed tmdb_id', () => {
        render(
            <ReIdentifyModal
                job={makeJob({ tmdb_id: 18409, tmdb_name: 'The Office', tmdb_year: 2005 })}
                onSubmit={vi.fn()}
                onCancel={vi.fn()}
            />,
        );
        expect(screen.getByText(/currently: the office \(2005\)/i)).toBeInTheDocument();
        expect(screen.getByText(/tmdb #18409/i)).toBeInTheDocument();
    });

    it('omits the current identification when tmdb_id is null (ambiguous disc)', () => {
        render(
            <ReIdentifyModal
                job={makeJob({ tmdb_id: null })}
                onSubmit={vi.fn()}
                onCancel={vi.fn()}
            />,
        );
        expect(screen.queryByText(/currently:/i)).not.toBeInTheDocument();
    });
});

describe('ReIdentifyModal season answer (#874)', () => {
    it('submits the typed season by default', async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn();
        render(<ReIdentifyModal job={makeJob({ detected_season: 2 })} onSubmit={onSubmit} onCancel={vi.fn()} />);

        expect(screen.getByRole('checkbox', { name: /all seasons/i })).not.toBeChecked();
        await user.click(screen.getByTestId('reidentify-submit'));

        expect(onSubmit).toHaveBeenCalledWith('Frasier', 'tv', 2, undefined);
    });

    it('submits season 0 (specials) as 0, not all seasons', async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn();
        render(<ReIdentifyModal job={makeJob({ detected_season: 0 })} onSubmit={onSubmit} onCancel={vi.fn()} />);

        expect(screen.getByLabelText('Season')).toHaveValue(0);
        await user.click(screen.getByTestId('reidentify-submit'));

        expect(onSubmit).toHaveBeenCalledWith('Frasier', 'tv', 0, undefined);
    });

    it('sends all seasons when the user ticks All seasons, and disables the number', async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn();
        render(<ReIdentifyModal job={makeJob({ detected_season: 2 })} onSubmit={onSubmit} onCancel={vi.fn()} />);

        await user.click(screen.getByRole('checkbox', { name: /all seasons/i }));
        expect(screen.getByRole('spinbutton', { name: /season/i })).toBeDisabled();
        await user.click(screen.getByTestId('reidentify-submit'));

        expect(onSubmit).toHaveBeenCalledWith('Frasier', 'tv', 'all', undefined);
    });

    it('opens on All seasons for a TV job that has no season yet', async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn();
        render(
            <ReIdentifyModal job={makeJob({ detected_season: undefined })} onSubmit={onSubmit} onCancel={vi.fn()} />,
        );

        expect(screen.getByRole('checkbox', { name: /all seasons/i })).toBeChecked();
        await user.click(screen.getByTestId('reidentify-submit'));

        expect(onSubmit).toHaveBeenCalledWith('Frasier', 'tv', 'all', undefined);
    });

    it('treats a blank season as all seasons, not season 1', async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn();
        render(<ReIdentifyModal job={makeJob({ detected_season: 2 })} onSubmit={onSubmit} onCancel={vi.fn()} />);

        await user.clear(screen.getByRole('spinbutton', { name: /season/i }));
        await user.click(screen.getByTestId('reidentify-submit'));

        expect(onSubmit).toHaveBeenCalledWith('Frasier', 'tv', 'all', undefined);
    });

    it('sends no season for a movie', async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn();
        render(
            <ReIdentifyModal
                job={makeJob({ content_type: 'movie', detected_title: 'Inception', detected_season: undefined })}
                onSubmit={onSubmit}
                onCancel={vi.fn()}
            />,
        );

        expect(screen.queryByRole('checkbox', { name: /all seasons/i })).not.toBeInTheDocument();
        await user.click(screen.getByTestId('reidentify-submit'));

        expect(onSubmit).toHaveBeenCalledWith('Inception', 'movie', undefined, undefined);
    });
});

describe('ReIdentifyModal flags shows without the disc season', () => {
    const BSG_CANDIDATES = JSON.stringify([
        { tmdb_id: 1972, name: 'Battlestar Galactica', year: '2004' },
        { tmdb_id: 71365, name: 'Battlestar Galactica', year: '2003' },
    ]);
    const SEASONS: Record<number, number[]> = { 1972: [0, 1, 2, 3, 4], 71365: [0, 1] };

    /** Seasons per show id; the TMDB search returns the two BSG shows. */
    function stubTmdb() {
        vi.stubGlobal(
            'fetch',
            vi.fn((url: string) => {
                const m = String(url).match(/\/api\/tmdb\/tv\/(\d+)\/seasons/);
                if (m) {
                    return Promise.resolve({
                        ok: true,
                        json: async () => ({ tmdb_id: Number(m[1]), season_numbers: SEASONS[Number(m[1])] ?? null }),
                    });
                }
                return Promise.resolve({
                    ok: true,
                    json: async () => ({
                        results: [
                            { tmdb_id: 1972, name: 'Battlestar Galactica', type: 'tv', year: '2004', poster_path: null, popularity: 75 },
                            { tmdb_id: 71365, name: 'Battlestar Galactica', type: 'tv', year: '2003', poster_path: null, popularity: 11 },
                        ],
                    }),
                });
            }),
        );
    }

    beforeEach(() => {
        resetShowSeasonsCache();
        stubTmdb();
    });
    afterEach(() => vi.unstubAllGlobals());

    it('marks the quick-pick twin that has no such season', async () => {
        render(
            <ReIdentifyModal
                job={makeJob({ detected_title: 'Battlestar Galactica', detected_season: 3, candidates_json: BSG_CANDIDATES })}
                onSubmit={vi.fn()}
                onCancel={vi.fn()}
            />,
        );
        const flags = await screen.findAllByTestId('candidate-no-season');
        expect(flags).toHaveLength(1);
        expect(flags[0]).toHaveTextContent('no Season 3');
        expect(flags[0].closest('button')).toHaveTextContent('#71365');
    });

    it('marks a search result without the season and warns when it is selected', async () => {
        const user = userEvent.setup();
        render(
            <ReIdentifyModal
                job={makeJob({ detected_title: 'Battlestar Galactica', detected_season: 3 })}
                onSubmit={vi.fn()}
                onCancel={vi.fn()}
            />,
        );
        await user.type(screen.getByPlaceholderText(/search for correct title/i), 'battlestar');
        const flag = await screen.findByTestId('tmdb-result-no-season', {}, { timeout: 2000 });
        expect(flag).toHaveTextContent('no Season 3');
        expect(screen.getAllByTestId('tmdb-result-no-season')).toHaveLength(1);

        await user.click(flag.closest('button')!);
        expect(await screen.findByTestId('identity-season-warning')).toHaveTextContent(
            'TMDB lists no Season 3 for this show (it has only Season 1).',
        );
    });

    it('says nothing when the show has the season', async () => {
        const user = userEvent.setup();
        render(
            <ReIdentifyModal
                job={makeJob({ detected_title: 'Battlestar Galactica', detected_season: 1 })}
                onSubmit={vi.fn()}
                onCancel={vi.fn()}
            />,
        );
        await user.type(screen.getByPlaceholderText(/search for correct title/i), 'battlestar');
        await screen.findByRole('button', { name: /2003/ }, { timeout: 2000 });
        await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/tmdb/tv/71365/seasons'));
        expect(screen.queryByTestId('tmdb-result-no-season')).not.toBeInTheDocument();
    });
});
