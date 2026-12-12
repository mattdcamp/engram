import { defineConfig } from '@hey-api/openapi-ts';

// The v2 app's typed API client and TanStack Query helpers, generated from the
// backend's OpenAPI schema. Run `npm run api:generate` after changing any
// endpoint. Every operation is generated, so a v2 screen can use an endpoint
// without touching this file; the bundler drops the ones nothing imports.
export default defineConfig({
    input: './src/v2/api/openapi.json',
    output: './src/v2/api/generated',
    plugins: ['@hey-api/client-fetch', '@hey-api/typescript', '@hey-api/sdk', '@tanstack/react-query'],
});
