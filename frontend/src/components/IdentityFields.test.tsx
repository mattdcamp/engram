import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import IdentityFields from './IdentityFields';

describe('IdentityFields', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { tmdb_id: 4589, name: 'Arrested Development', type: 'tv', year: '2003', poster_path: null, popularity: 20 },
        ],
      }),
    }) as never;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reports title changes to the parent', () => {
    const onChange = vi.fn();
    render(
      <IdentityFields
        value={{ title: '', contentType: 'tv', season: '1', tmdbId: undefined }}
        onChange={onChange}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/e\.g\./i), { target: { value: 'The Office' } });

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ title: 'The Office' }));
  });

  it('clears tmdbId when the title is typed manually', () => {
    const onChange = vi.fn();
    render(
      <IdentityFields
        value={{ title: 'Arrested Development', contentType: 'tv', season: '1', tmdbId: 4589 }}
        onChange={onChange}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/e\.g\./i), { target: { value: 'Arrested Dev' } });

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ tmdbId: undefined }));
  });

  it('hides the season field for movies', () => {
    render(
      <IdentityFields
        value={{ title: 'Inception', contentType: 'movie', season: '1', tmdbId: undefined }}
        onChange={vi.fn()}
      />,
    );

    expect(screen.queryByText(/season/i)).not.toBeInTheDocument();
  });

  it('selecting a search result sets title, type and tmdbId together', async () => {
    const onChange = vi.fn();
    render(
      <IdentityFields
        value={{ title: '', contentType: 'movie', season: '1', tmdbId: undefined }}
        onChange={onChange}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'arrested' } });
    await vi.advanceTimersByTimeAsync(600);
    fireEvent.click(await screen.findByText('Arrested Development'));

    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Arrested Development', contentType: 'tv', tmdbId: 4589 }),
      ),
    );
  });
  it('aborts a stale search so a slow earlier reply cannot overwrite newer results', async () => {
    const result = (tmdb_id: number, name: string) => ({
      tmdb_id, name, type: 'movie', year: '2021', poster_path: null, popularity: 1,
    });
    let releaseSlow: () => void = () => {};
    const signals: AbortSignal[] = [];
    globalThis.fetch = vi.fn((url: string, init?: RequestInit) => {
      signals.push(init!.signal!);
      const reply = (results: unknown[]) => ({ ok: true, json: async () => ({ results }) });
      if (url.endsWith('query=du')) {
        // The first query answers late, after the user has typed more.
        return new Promise((resolve) => {
          releaseSlow = () => resolve(reply([result(1, 'Stale Result')]));
        });
      }
      return Promise.resolve(reply([result(438631, 'Dune')]));
    }) as never;

    render(
      <IdentityFields
        value={{ title: '', contentType: 'movie', season: '1', tmdbId: undefined }}
        onChange={vi.fn()}
      />,
    );

    const search = screen.getByPlaceholderText(/search/i);
    fireEvent.change(search, { target: { value: 'du' } });
    await vi.advanceTimersByTimeAsync(600);
    fireEvent.change(search, { target: { value: 'dune' } });
    await vi.advanceTimersByTimeAsync(600);
    expect(await screen.findByText('Dune')).toBeInTheDocument();

    expect(signals[0].aborted).toBe(true);
    releaseSlow();
    await vi.advanceTimersByTimeAsync(50);
    expect(screen.queryByText('Stale Result')).not.toBeInTheDocument();
    expect(screen.getByText('Dune')).toBeInTheDocument();
  });
});
