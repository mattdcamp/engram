import { useMediaQuery } from '../../app/hooks/useMediaQuery';

/**
 * The review page was drawn for a wide window: a title list beside an
 * inspector, with the page's actions in its header. On a phone neither fits,
 * so below this width the page is one column: the inspector opens under the
 * selected title and the actions dock to the bottom of the screen (see
 * phoneLayout.tsx).
 *
 * Keep in step with the 768px breakpoint of the review rules in theme.css.
 */
const WIDE_QUERY = '(min-width: 768px)';

/** True from 768px up, and wherever `matchMedia` is missing (unit tests). */
export function useReviewIsWide(): boolean {
    return useMediaQuery(WIDE_QUERY);
}
