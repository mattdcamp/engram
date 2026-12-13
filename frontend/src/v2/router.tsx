import type { QueryClient } from '@tanstack/react-query';
import {
    type RouterHistory,
    createRootRouteWithContext,
    createRoute,
    createRouter,
    lazyRouteComponent,
    notFound,
} from '@tanstack/react-router';
import { artItemQuery, artLibraryQuery, collectionsQuery, type ArtKind } from './api/art';
import { parseArtSearch } from './art/search';
import { historyDetailQuery, historyListQuery, parseHistoryFilters } from './api/history';
import { importDefaultsQuery } from './api/importing';
import { preferencesQuery } from './api/preferences';
import { jobsQuery, reviewPlanQuery } from './api/queries';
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

// Art and collections for the library. Another branch adds `/library` (gaps);
// the two should become one Library section once both are in.
const artRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/art',
    validateSearch: parseArtSearch,
    loader: ({ context }) => context.queryClient.ensureQueryData({ ...artLibraryQuery(), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./art/ArtLibrary'), 'ArtLibrary'),
});

const artCollectionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/art/collections',
    loader: ({ context }) => context.queryClient.ensureQueryData({ ...collectionsQuery(), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./art/Collections'), 'Collections'),
});

const artItemRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/art/$kind/$folder',
    params: {
        parse: ({ kind, folder }) => {
            if (kind !== 'movie' && kind !== 'show') throw notFound();
            return { kind: kind as ArtKind, folder };
        },
        stringify: ({ kind, folder }) => ({ kind, folder }),
    },
    loader: ({ context, params }) =>
        context.queryClient.ensureQueryData({ ...artItemQuery(params.kind, params.folder), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./art/ArtItem'), 'ArtItem'),
});

export const routeTree = rootRoute.addChildren([
    artRoute,
    artCollectionsRoute,
    artItemRoute,
    homeRoute,
    queueRoute,
    reviewRoute,
    settingsRoute,
    importRoute,
    historyRoute,
    historyDetailRoute,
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
