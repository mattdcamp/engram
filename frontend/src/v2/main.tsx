import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { LiveUpdates } from './live/LiveUpdates';
import { forgetLocalCopy, keepLocalCopy, restoreLocalCopy } from './localCopy';
import { createQueryClient } from './queryClient';
import { createAppRouter } from './router';
import { SignedOut } from './SignedOut';
import { listenForInstall } from './ui/install';
import { listenForAlertClicks } from './ui/push';
import './v2.css';

const root = createRoot(document.getElementById('root')!);

if (window.location.pathname === '/signed-out') {
    // Engram's own sign-in sends signing out (and a failed sign-in) here. Drawn
    // without the app, which would ask the server and be sent to sign in again.
    forgetLocalCopy(window.localStorage);
    root.render(
        <StrictMode>
            <SignedOut />
        </StrictMode>,
    );
} else {
    // The browser's install prompt fires once, early: keep it for the Install command.
    listenForInstall();
    // A tapped alert can ask an open page to go to its disc. Listens only; registers nothing.
    listenForAlertClicks();

    const queryClient = createQueryClient();
    // Draw from the last copy first; the server's answers then update it.
    restoreLocalCopy(queryClient, window.localStorage, __APP_VERSION__);
    keepLocalCopy(queryClient, window.localStorage, __APP_VERSION__);
    const router = createAppRouter(queryClient);

    root.render(
        <StrictMode>
            <QueryClientProvider client={queryClient}>
                <LiveUpdates>
                    <RouterProvider router={router} />
                </LiveUpdates>
            </QueryClientProvider>
        </StrictMode>,
    );
}
