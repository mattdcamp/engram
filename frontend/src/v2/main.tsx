import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { LiveUpdates } from './live/LiveUpdates';
import { keepLocalCopy, restoreLocalCopy } from './localCopy';
import { createQueryClient } from './queryClient';
import { createAppRouter } from './router';
import { listenForInstall } from './ui/install';
import { listenForAlertClicks } from './ui/push';
import './v2.css';

// The browser's install prompt fires once, early: keep it for the Install command.
listenForInstall();
// A tapped alert can ask an open page to go to its disc. Listens only; registers nothing.
listenForAlertClicks();

const queryClient = createQueryClient();
// Draw from the last copy first; the server's answers then update it.
restoreLocalCopy(queryClient, window.localStorage, __APP_VERSION__);
keepLocalCopy(queryClient, window.localStorage, __APP_VERSION__);
const router = createAppRouter(queryClient);

createRoot(document.getElementById('root')!).render(
    <StrictMode>
        <QueryClientProvider client={queryClient}>
            <LiveUpdates>
                <RouterProvider router={router} />
            </LiveUpdates>
        </QueryClientProvider>
    </StrictMode>,
);
