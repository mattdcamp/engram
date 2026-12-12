/** What each job state is called, and which states mean Engram is busy or finished. */
export const STATE_LABELS: Record<string, string> = {
    idle: 'Waiting',
    identifying: 'Identifying',
    review_needed: 'Needs you',
    backing_up: 'Backing up',
    ripping: 'Ripping',
    matching: 'Matching',
    organizing: 'Adding to library',
    completed: 'In library',
    failed: 'Failed',
};

export const WORKING = new Set(['identifying', 'backing_up', 'ripping', 'matching', 'organizing']);
export const FINISHED = new Set(['completed', 'failed']);
