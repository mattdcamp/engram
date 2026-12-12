# Engram v2

The next interface, built beside the current one and served at **`/v2`**
(`rips.thecampbell.family/v2`). The current interface keeps `/` until v2
covers everything; then v2 moves to `/` and the old screens are deleted.

## Layout

| Path | What |
|---|---|
| `frontend/v2/index.html` | v2's page (a second Vite entry; the backend serves it for `/v2/*`) |
| `main.tsx` | Query client, live updates, router |
| `router.tsx` | Routes. Each loads its data through the query cache |
| `api/queries.ts` | The only way screens read server data: query options with readable names |
| `api/generated/` | Typed client + TanStack Query helpers generated from the backend's OpenAPI schema. Don't edit |
| `live/` | The one WebSocket, folded into the query cache |
| `routes/` | Pages |

## The stack, and why

- **TanStack Query** is the server-data cache every screen shares. Going back to a
  page shows it at once from cache and refreshes in the background. The WebSocket
  patches cached jobs and titles in place (`live/applyLiveMessage.ts`), so live
  progress needs no requests. A reconnect or a return to the tab refetches, so a
  phone that slept catches up.
- **TanStack Router** gives typed routes and URL parameters, so a broken link fails the
  build. Links preload their page's data when touched or hovered
  (`defaultPreload: 'intent'`), and pages are split into their own chunks.
- **React Compiler** memoizes automatically, so a live update re-renders the row that
  changed, not the page. It is enabled for `src/v2/` only, so the current
  interface builds exactly as before.
- **Its own look** (`v2.css`): a calm media app. System font, neutral greys, one
  accent, rounded surfaces, TMDB posters. Dark is the lead theme, and the page
  follows the device's light/dark setting. Each colour token (`bg-surface`,
  `text-muted`, `text-accent`, ...) is a CSS `light-dark()` pair, so components
  need no `dark:` variants. It doesn't reuse the current interface's Synapse
  tokens.
- **Tailwind classes** give real breakpoints, hover and focus styles, with no
  inline style objects and no JavaScript layout hooks.
- **`@hey-api/openapi-ts`** generates types, the client and the Query helpers from
  FastAPI's schema, so the frontend can't silently drift from the backend. It
  supports TypeScript 6 (openapi-typescript doesn't yet).

## Regenerating the API client

The client covers every backend endpoint. After changing any endpoint:

```sh
cd frontend
npm run api:generate   # exports the schema from the backend, then generates
```

Screens don't import from `api/generated/` directly: give the query or mutation
a readable name in `api/queries.ts` (or a sibling file) and use that.
