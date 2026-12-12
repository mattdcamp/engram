import type { QueryClient } from '@tanstack/react-query';
import {
    type RouterHistory,
    createRootRouteWithContext,
    createRoute,
    createRouter,
    lazyRouteComponent,
} from '@tanstack/react-router';
import { jobQuery, jobsQuery, reviewPlanQuery } from './api/queries';
import { Shell } from './Shell';

export interface RouterContext {
    queryClient: QueryClient;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({ component: Shell });

// Each route loads its data through the shared query cache. With intent
// preloading the loader runs when a link is touched or hovered, so the page
// usually has its data before the tap lands.
const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    loader: ({ context }) => context.queryClient.ensureQueryData({ ...jobsQuery(), revalidateIfStale: true }),
    component: lazyRouteComponent(() => import('./routes/Home'), 'Home'),
});

const reviewRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/review/$jobId',
    params: {
        parse: ({ jobId }) => ({ jobId: Number(jobId) }),
        stringify: ({ jobId }) => ({ jobId: String(jobId) }),
    },
    loader: ({ context, params }) =>
        Promise.all([
            context.queryClient.ensureQueryData({ ...jobQuery(params.jobId), revalidateIfStale: true }),
            context.queryClient.ensureQueryData({ ...reviewPlanQuery(params.jobId), revalidateIfStale: true }),
        ]),
    component: lazyRouteComponent(() => import('./routes/Review'), 'Review'),
});

export const routeTree = rootRoute.addChildren([homeRoute, reviewRoute]);

/** `history` is for tests; the app uses the browser's. */
export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
    return createRouter({
        routeTree,
        ...(history ? { history } : {}),
        basepath: '/v2',
        context: { queryClient },
        defaultPreload: 'intent',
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
