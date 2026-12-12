import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { LiveUpdates } from './live/LiveUpdates';
import { createQueryClient } from './queryClient';
import { createAppRouter } from './router';
import './v2.css';

const queryClient = createQueryClient();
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
