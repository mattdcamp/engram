import type { QueryClient } from '@tanstack/react-query';
import {
    type RouterHistory,
    createRootRouteWithContext,
    createRoute,
    createRouter,
    lazyRouteComponent,
    notFound,
    redirect,
} from '@tanstack/react-router';
import { artItemQuery, artLibraryQuery, collectionsQuery, type ArtKind } from './api/art';
import { parseArtSearch } from './art/search';
import { historyDetailQuery, historyListQuery, parseHistoryFilters } from './api/history';
import { importDefaultsQuery } from './api/importing';
import { libraryGapsQuery } from './api/library';
import { preferencesQuery } from './api/preferences';
import { jobsQuery, reviewPlanQuery } from './api/queries';
import { setQuery, setsQuery } from './api/sets';
import { configQuery } from './api/settings';
import { Shell } from './Shell';
import { NotFound, RouteProblem } from './ui/RouteStates';

export interface RouterContext {
    queryClient: QueryClient;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
    component: Shell,
    notFoundComponent: NotFound,
});

// Each route loads its data through the shared query cache. With intent
// preloading the loader runs when a link is touched or hovered, so the page
// usually has its data before the tap lands.
const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    loader: ({ context }) => context.queryClient.ensureQueryData({ ...jobsQuery(), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./routes/Home'), 'Home'),
});

// The review queue: every disc waiting on a decision, one open at a time.
// `/review/$jobId` is the same screen with that disc open.
const queue = lazyRouteComponent(() => import('./routes/Queue'), 'Queue');

const queueRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/review',
    loader: ({ context }) => context.queryClient.ensureQueryData({ ...jobsQuery(), revalidateIfStale: true }),
    component: queue,
});

const reviewRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/review/$jobId',
    params: {
        parse: ({ jobId }) => {
            const id = Number(jobId);
            if (!Number.isInteger(id) || id <= 0) throw notFound();
            return { jobId: id };
        },
        stringify: ({ jobId }) => ({ jobId: String(jobId) }),
    },
    loader: ({ context, params }) => {
        // The open disc's plan is fetched alongside, not awaited: its card shows a barber pole meanwhile.
        void context.queryClient.prefetchQuery(reviewPlanQuery(params.jobId));
        return context.queryClient.ensureQueryData({ ...jobsQuery(), revalidateIfStale: true });
    },
    component: queue,
});

// Quick approve: where the review alert opens when push_quick_approve is on.
// One disc, what one tap adds and skips, and "Add to library".
const quickReviewRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/review/$jobId/quick',
    params: {
        parse: ({ jobId }) => {
            const id = Number(jobId);
            if (!Number.isInteger(id) || id <= 0) throw notFound();
            return { jobId: id };
        },
        stringify: ({ jobId }) => ({ jobId: String(jobId) }),
    },
    component: lazyRouteComponent(() => import('./review/QuickApprove'), 'QuickApproveRoute'),
});

const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    // Preferences only pick the open section; the page works without them.
    loader: ({ context }) =>
        Promise.all([
            context.queryClient.ensureQueryData({ ...configQuery(), revalidateIfStale: true }),
            context.queryClient.prefetchQuery(preferencesQuery()),
        ]),
    component: lazyRouteComponent(() => import('./routes/Settings'), 'Settings'),
});

const importRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/import',
    // The open folder lives in the URL, so back and forward walk the folders.
    validateSearch: (search: Record<string, unknown>): { path?: string } =>
        typeof search.path === 'string' ? { path: search.path } : {},
    loader: ({ context }) =>
        context.queryClient.ensureQueryData({ ...importDefaultsQuery(), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./importing/ImportScreen'), 'Import'),
});

const historyRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/history',
    validateSearch: parseHistoryFilters,
    loaderDeps: ({ search }) => search,
    loader: ({ context, deps }) =>
        context.queryClient.ensureInfiniteQueryData({ ...historyListQuery(deps), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./history/HistoryList'), 'HistoryList'),
});

const historyDetailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/history/$jobId',
    params: {
        parse: ({ jobId }) => {
            const id = Number(jobId);
            if (!Number.isInteger(id) || id <= 0) throw notFound();
            return { jobId: id };
        },
        stringify: ({ jobId }) => ({ jobId: String(jobId) }),
    },
    loader: ({ context, params }) =>
        context.queryClient.ensureQueryData({ ...historyDetailQuery(params.jobId), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./history/HistoryDetail'), 'HistoryDetail'),
});

// Library gaps: the server walks the library (a network share), which can be
// slow the first time, so the page opens at once and shows that it is checking.
const libraryRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/library',
    loader: ({ context }) => {
        void context.queryClient.prefetchQuery(libraryGapsQuery());
    },
    component: lazyRouteComponent(() => import('./routes/Library'), 'Library'),
});

// Box sets: the list and start form, and one set's progress. Progress walks
// the show's library folder, so the page opens at once and shows that.
const setsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/sets',
    loader: ({ context }) => {
        void context.queryClient.prefetchQuery(setsQuery());
    },
    component: lazyRouteComponent(() => import('./routes/Sets'), 'Sets'),
});

const setDetailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/sets/$setId',
    params: {
        parse: ({ setId }) => {
            const id = Number(setId);
            if (!Number.isInteger(id) || id <= 0) throw notFound();
            return { setId: id };
        },
        stringify: ({ setId }) => ({ setId: String(setId) }),
    },
    loader: ({ context, params }) => {
        void context.queryClient.prefetchQuery(setQuery(params.setId));
    },
    component: lazyRouteComponent(() => import('./routes/SetDetail'), 'SetDetail'),
});

// Art and collections, under the Library section beside the gaps page.
const artRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/library/art',
    validateSearch: parseArtSearch,
    loader: ({ context }) => context.queryClient.ensureQueryData({ ...artLibraryQuery(), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./art/ArtLibrary'), 'ArtLibrary'),
});

const artCollectionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/library/collections',
    loader: ({ context }) => context.queryClient.ensureQueryData({ ...collectionsQuery(), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./art/Collections'), 'Collections'),
});

const artItemParams = {
    parse: ({ kind, folder }: { kind: string; folder: string }) => {
        if (kind !== 'movie' && kind !== 'show') throw notFound();
        return { kind: kind as ArtKind, folder };
    },
    stringify: ({ kind, folder }: { kind: ArtKind; folder: string }) => ({ kind, folder }),
};

const artItemRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/library/art/$kind/$folder',
    params: artItemParams,
    loader: ({ context, params }) =>
        context.queryClient.ensureQueryData({ ...artItemQuery(params.kind, params.folder), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./art/ArtItem'), 'ArtItem'),
});

// Art's first addresses, kept as redirects.
const oldArtRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/art',
    validateSearch: parseArtSearch,
    beforeLoad: ({ search }) => {
        throw redirect({ to: '/library/art', search, replace: true });
    },
});

const oldArtCollectionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/art/collections',
    beforeLoad: () => {
        throw redirect({ to: '/library/collections', replace: true });
    },
});

const oldArtItemRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/art/$kind/$folder',
    params: artItemParams,
    beforeLoad: ({ params }) => {
        throw redirect({ to: '/library/art/$kind/$folder', params, replace: true });
    },
});

export const routeTree = rootRoute.addChildren([
    artRoute,
    artCollectionsRoute,
    artItemRoute,
    oldArtRoute,
    oldArtCollectionsRoute,
    oldArtItemRoute,
    homeRoute,
    queueRoute,
    reviewRoute,
    quickReviewRoute,
    settingsRoute,
    importRoute,
    historyRoute,
    historyDetailRoute,
    libraryRoute,
    setsRoute,
    setDetailRoute,
]);

/** `history` is for tests; the app uses the browser's. */
export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
    return createRouter({
        routeTree,
        ...(history ? { history } : {}),
        context: { queryClient },
        defaultPreload: 'intent',
        defaultErrorComponent: RouteProblem,
        defaultNotFoundComponent: NotFound,
        // The query cache decides freshness; the router always asks it.
        defaultPreloadStaleTime: 0,
        scrollRestoration: true,
    });
}

declare module '@tanstack/react-router' {
    interface Register {
        router: ReturnType<typeof createAppRouter>;
    }
}
