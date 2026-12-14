# Engram v2

Engram's interface, served at **`/`** (`rips.thecampbell.family`). The old
interface is kept beside it at **`/v1`** for the few things only it does (see
"Only in the old interface" in Settings); when v2 covers those, the old
screens are deleted. v2 was first served under `/v2`: those addresses now
redirect to the same page at the root.

## Layout

| Path | What |
|---|---|
| `frontend/index.html` | v2's page (the main Vite entry; the backend serves it for every route but `/v1/*`) |
| `frontend/v1/index.html` | The old interface's page (a second Vite entry, router base `/v1`) |
| `main.tsx` | Query client, live updates, router |
| `router.tsx` | Routes. Each loads its data through the query cache |
| `api/queries.ts` | The only way screens read server data: query options with readable names |
| `api/generated/` | Typed client + TanStack Query helpers generated from the backend's OpenAPI schema. Don't edit |
| `live/` | The one WebSocket, folded into the query cache |
| `routes/` | Pages |
| `dashboard/` | The home screen's parts: disc cards for every phase, tracks, drives, free space, disc actions as commands |
| `routes/Library.tsx` | Library gaps (`/library`): per TV show, the episodes missing against TMDB and the disc that holds each |

## Library gaps

`GET /api/library/gaps` (`backend/app/api/library_routes.py`, rules in `backend/app/services/library_gaps.py`) walks the TV library and compares each show folder carrying a `{tmdb-N}` (or `[tmdbid-N]`) id with TMDB's aired episodes; other folders are listed as "Not checked". Seasons with nothing in the library yet are "not started" and folded away on the page. The disc named under a missing episode comes from past rips (any outcome) that matched a track to it; with none, nothing is said. The server keeps the walk for five minutes; "Check the library again" (`library.refresh`) walks it now.

## Alerts on a phone

Settings, **Alerts** (`settings/Alerts.tsx`, in the Notifications section, under Discord): Web Push, off by default (`push_enabled`). "Turn on alerts on this device" asks for notification permission, calls `POST /api/push/start` (the server makes its VAPID key pair the first time and switches alerts on), registers `public/sw.js`, subscribes with the server's public key and saves the subscription (`POST /api/push/devices`). The service worker is registered only then, and unregistered when this browser's device is removed (`ui/push.ts`); it handles `push` and `notificationclick` only, with no `fetch` handler and no cache. The device list (`GET /api/push/devices`) carries `endpoint_tag`, the first 16 hex digits of the endpoint's SHA-256, so the browser finds its own row without the server returning endpoints. States: no Push API, notifications blocked, iPhone/iPad outside the Home Screen app (`isIos`/`isStandalone` from `ui/install.ts`), alerts off for every device. Per-event switches: `push_notify_review`, `push_notify_completed`, `push_notify_failed` (`AlertSwitches` in `settings/sections.tsx`). The server side is `backend/app/core/web_push.py` (allowed push hosts, alert text, the request) and `backend/app/services/push_service.py` (keys, devices, sending from the same event stream as Discord). See `docs/alerts.md`.

Quick approve (`push_quick_approve`, off by default; a switch under "A disc needs you" in `AlertSwitches`): a review alert for a disc one tap can add opens `/review/$jobId/quick` (`review/QuickApprove.tsx`) instead of the review queue: the disc, what is added, what is skipped and why, one "Add to library" button and "Open full review". The server decides (`GET /api/jobs/{id}/quick-approve`, `backend/app/core/quick_approve.py`: the queue's approve-all rule, stricter) and decides again on `POST`, which takes the digest the screen showed and answers 409 with a reason when it refuses. Episodes already in the library are sent as skip, never replace; a film already there, any blocker but a library copy, a low-confidence or unmatched track, a conflict or a box-set film named from its length refuses. The alert payload gains `approve` (the job id); `public/sw.js` adds an "Add to library" notification action only where `Notification.maxActions > 0` (desktop Chromium and Firefox; Safari and iOS show no actions), POSTs with the site's cookies and confirms with a second notification, or opens the quick screen on any refusal, 401 or network error. Tests: `review/QuickApprove.test.tsx`, `ui/sw.test.ts` (runs `sw.js` against a fake worker scope), `settings/Alerts.test.tsx`.

## Box sets

A set is a show (optionally a season range) or a set of films (a TMDB collection, or films picked one by one) ripped disc after disc. One is active at a time; finished ones stay listed on `/sets`. Routes in `backend/app/api/set_routes.py`, rules in `backend/app/services/box_sets.py`, screens in `sets/`, `routes/Sets.tsx` and `routes/SetDetail.tsx`.

- While a set is active, each new disc is checked against it right after identification (one hook in `identify_disc`). A TV disc takes the set's show; its season is pre-filled from the disc label, else TheDiscDB, else the set's next season not yet complete (continuing the season of the last disc ripped under the set). It goes through the same path as an armed "this is show X season N" answer, recorded with source `box_set` (the "Set" badge on review). A disc that clearly is something else (TheDiscDB, the disc network or a strong TMDB reading of the label names another title) keeps its own identity and its card asks "Not part of <set>?", with one tap to take it anyway.
- A film set links discs identified as one of its films, never renames a confidently identified film, and names an unsure disc only from a candidate in the set or the one missing film whose runtime fits. A film named from its runtime alone still rips unattended, but under a reidentify prompt (`ManualIdentity.review_reason`), so it ends in review before it is added to the library; the card says "Named by <set> from its length. Check it before adding." With rip only what's missing on, the set's identity is in place before that step runs, so it weighs the disc as the set's show.
- The disc card shows the pre-filled season with a one-tap season picker (a re-identify). Home shows one line for the active set ("Game of Thrones · S1–S8 · 23 of 73 episodes · next: S2 disc 3"), and "Set complete" with Finish when everything is in the library. Palette: "Start a set", "Open the active set", "Finish the set".
- With no set active nothing changes: no hook output, no note, no Home line.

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
  changed, not the page. It is enabled for `src/v2/` only, so the old
  interface builds exactly as before.
- **Its own look** (`v2.css`): a utility you work in, with big TMDB posters and
  preview stills as the one media touch (never shrink them). Dense rows, flat
  surfaces with a 1px `line` border instead of soft rings and tinted washes,
  small radii (`rounded-lg` cards, `rounded-md` buttons and inputs, `rounded-sm`
  status tags), lists as rows with dividers. Figures are tabular, paths and codes
  mono. The accent marks the one primary action, the current screen and focus;
  colour otherwise only means good, warn or bad. Nothing a person reads is under
  13px, and inputs are 16px on phones so iOS doesn't zoom. Text meets WCAG AA in
  both themes. Dark is the lead theme, and the page follows the device's
  light/dark setting unless the theme setting (Settings, Appearance; the
  `appearance.theme` preference, `ui/theme.ts`) holds it to one: that puts
  `data-theme` on the root, which only sets `color-scheme`. Each colour token (`bg-surface`,
  `text-muted`, `text-accent`, ...) is a CSS `light-dark()` pair, so components
  need no `dark:` variants. It doesn't reuse the old interface's Synapse
  tokens.
- **Tailwind classes** give real breakpoints, hover and focus styles, with no
  inline style objects and no JavaScript layout hooks.
- **`@hey-api/openapi-ts`** generates types, the client and the Query helpers from
  FastAPI's schema, so the frontend can't silently drift from the backend. It
  supports TypeScript 6 (openapi-typescript doesn't yet).

## Words

Moving a rip into the library is **adding** it: the action is "Add to library" ("Add 2
episodes to the library"), while it happens a disc is "Adding to library", and afterwards it
is "In library" (a state) or "added" (in a sentence). v2 doesn't say "file", "filed" or
"filing" for this; "file" only means a file on disk. The API keeps its own names (`filed`,
`organizing`, `organized_to`): only the words people read changed.

## Where a pick came from

The review plan carries `identity_sources` for the disc and `sources` for each track (built in `backend/app/core/review_sources.py` from what the pipeline already stored): one entry per source that ran and left evidence (AI, Dialogue, Heuristics, TMDB, DiscDB, You, ...), with its own original confidence where it measured one (never review's 1.0), its stance on the answer as it stands, a summary and a few detail rows. `review/SourceBadges.tsx` draws them as small tap targets (`AI 95%`, `DiscDB`) at the top of the review card and beside each track's length; hover, focus or a tap opens the details, a second tap, Escape or a tap outside closes them, and on a phone they open as a sheet at the bottom. Tones: 75% and up good, 50% and up warn, below that bad (`review/sources.ts`).

## Art and collections

`art/` is the Library section's Art and Collections views (nav "Library"; tabs Gaps `/library`, Art `/library/art`, Collections `/library/collections`, in `art/LibraryTabs.tsx`; the old `/art...` addresses redirect). Art is a grid of every movie and show in the library with marks for the art each has, search and filters (`art/search.ts`, kept in the address); an item page (`/library/art/$kind/$folder`) with one section per kind of art (current image, candidates from TMDB and fanart.tv by source, Paste link, Upload, Remove) and season posters per season; and Collections (each TMDB collection, its parts in the library or missing, Write to library / Remove). History's detail links "Choose art" for a disc that was added. The server writes the files beside the media for Jellyfin and Plex to read (`docs/art-and-collections.md`); data comes through `api/art.ts`.

## Rip only what's missing

With the `rip_only_missing` setting (Settings, Ripping), the server skips before the rip each track it knows is already in the library (`backend/app/services/library_presence.py`: the same track added by an earlier job of the disc and its file still there, or TheDiscDB's episode held at the same quality or better). The track is SKIPPED with `already_in_library` in its `match_details` (`episode`, `job_id`, `library_path`, `evidence`). `dashboard/discPhase.ts` (`inLibrary`) reads it: the track reads "Already in the library" with the episode and a link to the job that added it, and "Rip anyway" (the un-skip) is offered while nothing has been ripped, not during a rip, which already has its track list. A disc with nothing left to rip finishes with `NOTHING_MISSING_MESSAGE` as its reason, shown on its card. Review lists these tracks under Done (`already_in_library`), and the season roster marks their episodes `in_library`, not missing.

## Compare before replace

When a track would land where a file is already in the library (a TV episode already there, or the movie), the destination preview (`POST /api/jobs/{id}/review/destinations`) adds `comparison`: the library copy and the rip side by side (`library` / `rip`: size, modified time, length, video codec, frame size and label, HDR, audio, subtitle count), the facts that differ, and a verdict for the rip: `better` / `worse` / `same`, or `different` when the lengths are more than a few percent apart (another cut, so replacing would be a mistake). Rules: `backend/app/core/media_compare.py`. Files are read with ffprobe in `backend/app/services/media_probe.py`: a short timeout each, a few per request, cached by path + size + mtime; a file that can't be read still gives size and time, and the rip falls back to what the job stored. `comparison.complete` is false while a file waits for the next request, and the review card asks again every 3 s until it isn't.

`review/LibraryCompare.tsx` draws it under Skip / Keep both / Replace (and in the movie's confirm dialog): one line ("In library: This rip is higher resolution · 720p → 1080p") that opens on a tap into a three-column table (fact, In library, This rip) with differing rows marked. It informs the choice only: Skip stays the default and nothing is sent until the button is pressed.

## Regenerating the API client

The client covers every backend endpoint. After changing any endpoint:

```sh
cd frontend
npm run api:generate   # exports the schema from the backend, then generates
```

Screens don't import from `api/generated/` directly: give the query or mutation
a readable name in `api/queries.ts` (or a sibling file) and use that.

## The local copy

v2 always draws from a local copy of what the server last said (`localCopy.ts`: the query cache, saved in the browser). It is there the moment the page opens, including after a reload, and a screen changes only when the server answers: new data replaces the copy, an error is shown beside it (`ui/RefreshProblem.tsx`). Rules that follow from this:

- Never blank a screen, show a skeleton over data you already have, or reset a figure to zero while a request is on its way.
- A progress bar is drawn at its known figure and moves only when the figure changes; with no figure it shows a barber pole (`ui/ProgressBar.tsx`).
- Route loaders use `ensureQueryData({ ..., revalidateIfStale: true })`: show the copy now, refresh behind it.
- A query that must not be kept in the browser sets `meta: { localCopy: false }`.
- The copy is a cache, not storage: settings and preferences live on the server.

## Signed out or unreachable

The copy keeps a page looking alive after the sign-in (a gateway's, or Engram's own) runs out or the server goes away. `ui/SessionNotice.tsx` (logic in `live/reach.ts`) asks `/health` without following redirects, and then, when `/health` says Engram's own sign-in is on (`sign_in`), `/api/auth/me` (401 when this browser isn't signed in), when the live connection has been down for 10 seconds or an API request fails with a network error or 401, and shows "Signed out" or "Can't reach Engram" at the top of every screen with a Reload command (`app.reload`). A lost sign-in reloads the page by itself, once a minute at most per tab, which sends the browser through the sign-in and back to the same address (the gateway does that, or Engram's server for a page load without a session); an unreachable server never reloads. The notice clears once `/health` answers and the live connection is back. API requests send `X-Requested-With: XMLHttpRequest` so proxies that honour it answer with a 401 instead of a redirect.

Engram's own sign-in (`docs/sign-in.md`, Settings, Sign-in in `settings/SignIn.tsx`) is off by default. From any computer but the server, saving its settings and turning it on need the setup code Engram writes to its log (the screen has a button to ask for one); while it is on, only admins can change them. When it is on, the header shows the user's name and Sign out (`ui/UserMenu.tsx`, commands `auth.sign-out` and `auth.sign-out-everywhere`). Signing out, and a refused sign-in, land on `/signed-out` (`SignedOut.tsx`), which `main.tsx` draws on its own, without the app's data or live connection, and which drops the local copy.

## Jellyfin

Settings, Jellyfin holds the server address Engram calls (an in-cluster one in production), an API key (a secret like the others: shown only as "Key saved", and the server sends the saved key only to the saved address, so a typed address needs a typed key), an optional address for links, and "Scan Jellyfin after adding to the library" (off until an address and key are saved). With the switch on, the backend asks Jellyfin for a full library scan shortly after files are added, several adds making one scan; a Jellyfin that is down never holds up an add. A disc in the library gets "Play in Jellyfin" (`history/JellyfinLink.tsx`) on its History page and its "Since last time" row: the server looks the disc's TMDB id up in Jellyfin (`GET /api/jobs/{id}/jellyfin`) and the link opens it in a new tab. Until Jellyfin has scanned it in, History says "Not in Jellyfin yet" and the row shows nothing.

## Commands

Every action is a command (`commands/types.ts`): an id, a name, `perform`, and optionally a `shortcut`. A screen registers its commands with `useCommands([...])` and draws their buttons with `CommandButton`; the same definition appears in the palette (Ctrl/Cmd+K). To give an action a keyboard shortcut later, add `shortcut` to its definition.

## Installed as an app

v2 installs from the web: Install in Chrome and Edge, Add to Home Screen on Android and iOS. It then opens in its own window at `/`.

- `public/manifest.webmanifest` names it, sets `display: standalone`, the dark bar and splash colours, the icons and two shortcuts (Review queue, History). `index.html` links it with `crossorigin="use-credentials"`: the gateway sign-in redirects any request without its cookie, the manifest included. The backend serves it as a root file (`application/manifest+json`, revalidated each time), not as an SPA route.
- Icons live in `public/brand/web/` (`/brand/web/`): `icon-192/512` (the app icon), `maskable-192/512` (full-bleed, for Android's shapes) and `apple-touch-icon.png` (180px, opaque). Regenerate them from the mark with `npm run brand:web` (sharp, already a dev dependency).
- `<meta name="theme-color">` has one tag per scheme; `ui/theme.ts` points both at the held theme's top-bar colour.
- `ui/install.ts` keeps the browser's `beforeinstallprompt` (listened for in `main.tsx`, before rendering) and decides the offer: an Install button (the palette's "Install as an app", `app.install`, and a box under Settings' sections) where the browser has a prompt; "Tap Share, then Add to Home Screen" on iPhone and iPad; nothing when already running installed (`display-mode: standalone`) or where the browser can't install.
- The page runs edge to edge (`viewport-fit=cover`): the top bar, the page and anything fixed to the bottom pad by `env(safe-area-inset-*)`. A new bar or sheet fixed to an edge must do the same.
- No service worker yet. Nothing needs one to install, and one that caches would risk an old build after a deploy or a cached page in place of the sign-in. Push notifications will add one (no fetch handler, no caching); registering it later needs no reinstall.

## What came over from the old interface

The December 2026 parity pass brought these over. Each is where you would look for it; the tests sit beside the files.

| Feature | Where |
|---|---|
| Answer a name, season or same-name question on a disc that is still ripping; "Wrong title?" | `dashboard/IdentityDialog.tsx`, commands in `dashboard/useDiscActions.ts` |
| Stop the track being ripped (two presses; setting `stop_track_enabled`) | `dashboard/StopTrack.tsx` |
| Episodes on disc (setting `disc_episode_entry`) | `dashboard/DiscEpisodesDialog.tsx`, `dashboard/useDiscEpisodes.ts` |
| TMDB search when arming a drive | `dashboard/Drives.tsx` |
| AI identity suggestion with "Use suggestion", on the disc card and the review page | `review/AiIdentitySuggestion.tsx` |
| Track facts: audio languages, version marker, chapters, playlist, earlier rips | `ui/TrackFacts.tsx`, `ui/priorRips.ts` |
| Re-match: one track, a contested episode, ticked tracks, the whole disc, TheDiscDB or Engram's match | `review/rematch.ts`, `api/rematch.ts` |
| Episode ordering per show and TheTVDB numbering | `review/EpisodeOrdering.tsx`, `api/ordering.ts` |
| AI on a track: live activity, "Try AI match", the suggestion with its quotes, one-tap accept | `review/TrackAi.tsx`, `review/aiFacts.ts` |
| Specials (season 0) in the season picker | `review/season.ts` |
| Library marks in the episode pickers and the "Every episode" list | `review/episodeOptions.ts`, `review/episodeCoverage.ts`, `review/SeasonEpisodes.tsx` |
| One track covering several episodes ("Also covers") | `review/AlsoCoversSelect.tsx`, `review/episodeCodes.ts` |
| Same-name season warning on TMDB results | `review/seasonCheck.ts`, `review/SeasonNote.tsx` |
| Missing reference subtitles warning and upload | `review/SubtitleUpload.tsx`, `api/subtitles.ts` |
| Review keyboard shortcuts and the `?` list | `review/shortcuts.ts`, `review/useTrackShortcuts.ts`, `review/ShortcutsOverlay.tsx` |
| History: discard an added track, staging folder of a failed disc, disc record, numbers, "Needs review" filter | `history/EditForms.tsx`, `history/StagingFolder.tsx`, `history/DiscRecord.tsx`, `history/HistoryStats.tsx` |
| Open in player and Copy stream URL, with signed links while sign-in is on (`docs/sign-in.md`, "Media player links") | `ui/PlayerLinks.tsx`, `api/player.ts` |
| Restart (packaged app, or Kubernetes for a signed-in admin) | `settings/Restart.tsx` |

Left in the old interface on purpose, as rarely used: updates and what's new, bug reports, settings export and import, first-run setup, phase timeouts, LAN access and its QR code, Discord templates, the fingerprint network (consent prompt, contributing, "forget me", library seeding), TheDiscDB contributions and the Contribute page, and the old dashboard's extras (speech-to-text badge, compact list, All/Active/Done filter, browser notifications). Several of those need a request from Engram's own machine (`require_localhost`), so they cannot work through a gateway in either interface.
