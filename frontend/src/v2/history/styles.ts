/** Shared class lists for History's controls (tokens only, so dark and light both work). */
export const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';
export const BUTTON = {
    primary: `rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS}`,
    danger: `rounded-md bg-bad px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS}`,
    plain: `rounded-md px-3 py-1.5 text-sm text-muted hover:bg-raised hover:text-ink disabled:opacity-50 ${FOCUS}`,
};
export const FIELD = `block w-full rounded-md border border-line bg-raised px-3 py-2 text-base text-ink sm:text-sm placeholder:text-faint ${FOCUS}`;
