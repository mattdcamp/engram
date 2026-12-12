import type { QueryClient } from '@tanstack/react-query';
import {
    createRootRouteWithContext,
    createRoute,
    createRouter,
    lazyRouteComponent,
} from '@tanstack/react-router';
import { jobsQuery } from './api/queries';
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
    loader: ({ context }) => context.queryClient.ensureQueryData(jobsQuery()),
    component: lazyRouteComponent(() => import('./routes/Home'), 'Home'),
});

export const routeTree = rootRoute.addChildren([homeRoute]);

export function createAppRouter(queryClient: QueryClient) {
    return createRouter({
        routeTree,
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
