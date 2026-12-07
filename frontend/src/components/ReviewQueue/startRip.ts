import type { DiscTitle, Job, TitleState } from '../../types';

// Mirrors start_rip_refusal in backend/app/models/disc_job.py. The backend refuses
// POST /api/jobs/{id}/start with 409 when that returns a reason, so the two must
// agree or the header offers a button that can only fail.
const PRE_RIP_STATES: ReadonlySet<TitleState> = new Set<TitleState>(['pending', 'skipped']);

// Mirrors PLAY_ALL_REASON in backend/app/models/disc_job.py.
const PLAY_ALL_REASON = 'Play All concatenation title';

type RipTitle = Pick<DiscTitle, 'state'> &
  Partial<Pick<DiscTitle, 'output_filename' | 'organized_to' | 'match_details'>>;

/** A title the TV pass set aside as a Play All concatenation before the rip:
 *  completed, yet never ripped. Mirrors is_unripped_play_all on the backend. */
function isUnrippedPlayAll(t: RipTitle): boolean {
  if (t.state !== 'completed' || t.output_filename || t.organized_to) return false;
  let details: unknown = t.match_details;
  if (typeof details === 'string') {
    try {
      details = JSON.parse(details);
    } catch {
      return false;
    }
  }
  return (
    typeof details === 'object' &&
    details !== null &&
    (details as { reason?: unknown }).reason === PLAY_ALL_REASON
  );
}

/** True when the disc has not left the drive yet, so a full rip is the right
 *  action (pre-rip review: name prompt, unclear movie vs TV). A post-rip review
 *  (low-confidence match, file conflict) must not offer it: the disc is usually
 *  ejected, and partially ripped tracks have per-title re-rip instead (#710).
 *  Deselected titles count too, because movie extras are deselected after they
 *  are ripped. A Play All title set aside before the rip does not: it is
 *  completed without having been ripped. A completed backup also released the
 *  drive, even when every title is still pending. */
export function canStartRip(job: Pick<Job, 'backup_status'>, titles: RipTitle[]): boolean {
  if (job.backup_status === 'completed') return false;
  return titles.every((t) => PRE_RIP_STATES.has(t.state) || isUnrippedPlayAll(t));
}

/** How the review reason of a disc held before its rip begins (hold before
 *  rip is on). Mirrors RIP_HOLD_REASON in
 *  backend/app/services/identification_coordinator.py: the card keys on it to
 *  offer the track list and Start rip in place. */
export const RIP_HOLD_REASON_PREFIX = 'Holding before the rip';

/** True for a disc that was scanned and is waiting for Start rip because hold
 *  before rip is on, as opposed to one parked on a question about its title. */
export function isRipHeld(
  job: Pick<Job, 'state' | 'review_reason' | 'backup_status'>,
  titles: RipTitle[],
): boolean {
  return (
    job.state === 'review_needed' &&
    !!job.review_reason?.startsWith(RIP_HOLD_REASON_PREFIX) &&
    titles.length > 0 &&
    canStartRip(job, titles)
  );
}

/** The user-facing message from a failed /start response: FastAPI's `detail`
 *  when the body is JSON, otherwise the raw text. */
export function startRipErrorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.detail === 'string') return parsed.detail;
  } catch {
    // Not JSON: fall through to the raw body.
  }
  return `Failed to start: ${body}`;
}
