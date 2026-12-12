import { defineConfig } from '@hey-api/openapi-ts';

// The v2 app's typed API client and TanStack Query helpers, generated from the
// backend's OpenAPI schema. Run `npm run api:generate` after changing an
// endpoint v2 uses. Only the operations listed here are generated, so the
// output stays small and readable; add one when a v2 screen needs it.
export default defineConfig({
    input: './src/v2/api/openapi.json',
    output: './src/v2/api/generated',
    parser: {
        filters: {
            operations: {
                include: [
                    'GET /api/jobs',
                    'GET /api/jobs/{job_id}',
                    'GET /api/jobs/{job_id}/titles',
                    'GET /api/jobs/{job_id}/review-plan',
                    'GET /api/jobs/{job_id}/poster',
                    'GET /api/jobs/{job_id}/season-roster',
                    'POST /api/jobs/{job_id}/review',
                    'POST /api/jobs/{job_id}/review/batch',
                    'POST /api/jobs/{job_id}/start',
                ],
            },
        },
    },
    plugins: ['@hey-api/client-fetch', '@hey-api/typescript', '@hey-api/sdk', '@tanstack/react-query'],
});
