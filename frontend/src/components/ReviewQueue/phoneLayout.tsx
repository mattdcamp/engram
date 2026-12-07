import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

/*
 * Where two parts of the review page go in its phone layout (below 768px, see
 * useReviewIsWide). In the wide layout both render exactly where they stand.
 */

/**
 * The page header's actions (Save, Process, Start rip, Re-match all).
 *
 * `host` undefined: wide layout, rendered where they stand, in the header.
 * Otherwise they are rendered into `host`, the bar docked to the bottom of the
 * screen, and nothing is rendered until that bar has mounted.
 */
export function ReviewActions({
    host,
    children,
}: {
    host: HTMLElement | null | undefined;
    children: ReactNode;
}) {
    if (host === undefined) return <>{children}</>;
    return host ? createPortal(children, host) : null;
}

/**
 * The inspector for the selected title.
 *
 * Wide layout: the column beside the list. Phone layout (`inline`): moved into
 * `slot`, which the title list renders under the selected row, so tapping a
 * title opens its inspector right there instead of somewhere below the list.
 */
export function InspectorPlacement({
    inline,
    slot,
    children,
}: {
    inline: boolean;
    slot: HTMLElement | null;
    children: ReactNode;
}) {
    if (!inline) return <div>{children}</div>;
    return slot
        ? createPortal(<div data-testid="review-inline-inspector">{children}</div>, slot)
        : null;
}
