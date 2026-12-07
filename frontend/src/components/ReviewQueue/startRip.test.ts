import { describe, expect, it } from 'vitest';
import type { TitleState } from '../../types';
import { RIP_HOLD_REASON_PREFIX, canStartRip, isRipHeld, startRipErrorMessage } from './startRip';

const t = (state: TitleState) => ({ state });
const noBackup = { backup_status: null };

describe('canStartRip (#710)', () => {
  it('allows a pre-rip review where every title is pending', () => {
    expect(canStartRip(noBackup, [t('pending'), t('pending')])).toBe(true);
  });

  it('allows a job with no titles yet (name prompt before scan)', () => {
    expect(canStartRip(noBackup, [])).toBe(true);
  });

  it('treats skipped titles as not ripped', () => {
    expect(canStartRip(noBackup, [t('pending'), t('skipped')])).toBe(true);
  });

  it.each<TitleState>(['review', 'matched', 'completed', 'failed', 'queued', 'ripping'])(
    'hides Start rip once a title is %s',
    (state) => {
      expect(canStartRip(noBackup, [t('pending'), t(state)])).toBe(false);
    },
  );

  describe('a Play All title set aside before the rip', () => {
    const playAll = {
      state: 'completed' as TitleState,
      output_filename: null,
      match_details: JSON.stringify({ reason: 'Play All concatenation title' }),
    };

    it('does not count as ripped', () => {
      expect(canStartRip(noBackup, [t('pending'), playAll])).toBe(true);
    });

    it('counts as ripped once it has a file', () => {
      expect(canStartRip(noBackup, [t('pending'), { ...playAll, output_filename: 'a.mkv' }])).toBe(
        false,
      );
    });

    it('counts as ripped once it was filed', () => {
      expect(canStartRip(noBackup, [t('pending'), { ...playAll, organized_to: '/tv/a.mkv' }])).toBe(
        false,
      );
    });

    it('is not mistaken for any other completed title', () => {
      expect(
        canStartRip(noBackup, [
          t('pending'),
          { ...playAll, match_details: JSON.stringify({ reason: 'Extra' }) },
        ]),
      ).toBe(false);
      expect(canStartRip(noBackup, [t('pending'), { ...playAll, match_details: 'not json' }])).toBe(
        false,
      );
    });
  });

  it('hides Start rip after a completed backup released the drive', () => {
    expect(canStartRip({ backup_status: 'completed' }, [t('pending')])).toBe(false);
  });

  it('keeps Start rip when the backup failed and nothing was ripped', () => {
    expect(canStartRip({ backup_status: 'failed' }, [t('pending')])).toBe(true);
  });
});

describe('startRipErrorMessage', () => {
  it('shows the 409 detail rather than raw JSON', () => {
    expect(startRipErrorMessage('{"detail":"This disc has already been ripped."}')).toBe(
      'This disc has already been ripped.',
    );
  });

  it('falls back to the raw body when it is not JSON', () => {
    expect(startRipErrorMessage('Internal Server Error')).toBe(
      'Failed to start: Internal Server Error',
    );
  });
});

describe('isRipHeld', () => {
  const held = {
    state: 'review_needed' as const,
    review_reason: `${RIP_HOLD_REASON_PREFIX}. Skip the tracks you do not want, then start the rip.`,
    backup_status: null,
  };

  it('is true for a scanned disc waiting on hold before rip', () => {
    expect(isRipHeld(held, [t('pending'), t('skipped')])).toBe(true);
  });

  it('is false for any other review reason', () => {
    expect(isRipHeld({ ...held, review_reason: 'Low confidence match' }, [t('pending')])).toBe(false);
    expect(isRipHeld({ ...held, review_reason: null }, [t('pending')])).toBe(false);
  });

  it('is false once the rip has begun or a track was ripped', () => {
    expect(isRipHeld({ ...held, state: 'ripping' }, [t('pending')])).toBe(false);
    expect(isRipHeld(held, [t('pending'), t('review')])).toBe(false);
  });

  it('is false before the titles are known', () => {
    expect(isRipHeld(held, [])).toBe(false);
  });
});
