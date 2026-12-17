# Configuration

## Config Wizard

On first launch, Engram presents a Config Wizard that walks you through essential setup:

- **MakeMKV path** -- auto-detected if on your system PATH
- **FFmpeg path** -- auto-detected if on your system PATH
- **Staging path** -- where ripped files are stored temporarily
- **Library paths** -- separate directories for Movies and TV shows
- **TMDB Read Access Token** -- for media metadata and poster art
- **MakeMKV license key** -- your MakeMKV registration key

Settings are stored in the SQLite database and can be edited at any time from the Settings page (gear icon in the dashboard header).

## TMDB API Token

The TMDB setting requires a **Read Access Token** (v4 auth), **not** the shorter v3 API Key.

To obtain your token:

1. Create an account at [TMDB](https://www.themoviedb.org/).
2. Go to [API Settings](https://www.themoviedb.org/settings/api).
3. Copy the **Read Access Token** -- this is a long JWT string starting with `eyJ...`.

!!! warning "Common mistake"
    The v3 "API Key" is a short alphanumeric string. Engram needs the v4 "Read Access Token" (the long JWT). Using the wrong one will cause TMDB lookups to fail silently.

The configuration field is named `tmdb_api_key` for backwards compatibility, but it expects the v4 Read Access Token.

## TheTVDB Episode Numbering

Some shows are numbered differently by TMDB and by TheTVDB. Justice League (2001) is one: TMDB lists the pilot as one episode (24 in Season 1), while TheTVDB and the Blu-ray split it into three (26). TMDB numbering is the default; TheTVDB numbering is chosen per show, from the review page.

Release builds include a TheTVDB key. Docker and source installs can set the `TVDB_API_KEY` environment variable or enter a key in Settings. A key on its own changes nothing: it lets Engram offer TheTVDB numbering. A key you enter in Settings replaces the built-in one; **Remove saved key** goes back to it. If TheTVDB refuses a key, the log line says whether it was the built-in key or the one from Settings, and TheTVDB's reason.

- **Suggestion.** When a disc's subtitles are fetched, Engram compares the two catalogues for that season. If they differ, the review page suggests switching.
- **Switching by hand.** Any TV disc in review shows an **Episode ordering** selector with a **TheTVDB** option while a key is configured, whether or not a difference was detected. Choosing it fetches TheTVDB-numbered subtitles and re-matches the disc, without re-ripping. Later discs of the show start in TheTVDB numbering.
- **Identify the show first.** The switch needs the show's TMDB entry. If you correct a disc's identity, pick the series from the search results; typing only the name works too, and Engram then looks the name up as the type you chose (TV or movie).

## Environment Variables

An optional `backend/.env` file can override server-level defaults. These settings are **not** managed through the Config Wizard -- they control the server itself.

| Variable | Description | Default |
|----------|-------------|---------|
| `DATABASE_URL` | SQLite connection string | `sqlite+aiosqlite:///./engram.db` |
| `HOST` | Server bind address | `127.0.0.1` |
| `PORT` | Server port | `8000` |
| `DEBUG` | Enable simulation endpoints | `false` |

Example `.env` file:

```ini
DEBUG=true
HOST=0.0.0.0
PORT=8000
```

!!! note
    The `.env` file is optional. All fields have sensible defaults. The file is included in `.gitignore` and should never be committed.

## LAN Access (Dashboard on Other Devices)

By default Engram binds to `127.0.0.1` (localhost only), so the dashboard is only reachable on the machine running Engram. To monitor from a phone, tablet, or another computer on the same network:

### Via Settings (Windows desktop)

1. Open the Settings page (gear icon) → **Preferences** step.
2. Enable **"Allow access from other devices on my network (LAN)"**.
3. The panel below the toggle shows your LAN address and a QR code once the change is applied.
4. Click **Save**, then **Restart now** when Settings offers it (packaged build) — the bind address is fixed at startup. A source or Docker run shows how to restart instead, and **Restart now** stays disabled while a disc is being processed.

!!! warning "No authentication"
    Engram has no login. Anyone on your network can view job status and control the application.
    Only enable this on a trusted home network.

After restart, access the dashboard from any device on your LAN at `http://<host-ip>:8000`.
The QR code makes it easy to open on a phone or tablet.

### Via environment variable (power users / Docker)

Set `HOST=0.0.0.0` in your `backend/.env` file (or pass it as an environment variable in Docker).
The env var takes precedence over the UI toggle:

```ini
HOST=0.0.0.0
PORT=8000
```

For Docker containers this is typically the right approach — the container has its own network
namespace, so binding to `127.0.0.1` inside the container would make it unreachable even via
published ports.

## Configuration Sources

Configuration is resolved in this priority order:

1. **Database** (`app_config` table) -- runtime configuration, editable via API and Config Wizard
2. **Environment variables** (or `.env` file) -- server-level settings only
3. **Defaults** -- hardcoded in the `AppConfig` model

## Moving Settings to Another Install

**Settings > Import & Export** saves your configuration to a file and loads it on another install, for example when moving to a new machine, switching between the desktop build and Docker, or rebuilding after a lost database. First-run setup also offers **Restoring from another install? Import a settings file** on its first step.

### Export

**Download settings file** saves `engram-settings-YYYY-MM-DD.json` with your paths, preferences, thresholds, naming formats, Discord templates and toggles, and AI, TheDiscDB and OpenSubtitles choices.

Keys and passwords (MakeMKV key, TMDB token, TheTVDB key, AI key, OpenSubtitles key and password, TheDiscDB key, Discord webhook) are left out unless you tick **Include keys and passwords**. The file is then named `...-with-keys.json`. It is not encrypted: anyone who has it can use those credentials, so store it like a password.

An export with keys works only when the dashboard is opened as `localhost` or by IP address (for example `http://192.168.1.50:8000`). Opened under another host name, Engram refuses, because that is how a malicious web page would try to read the file through your browser. Export without keys works from any address.

These are never exported or imported, because they belong to one install:

- whether first-run setup is finished (the new install still walks you through setup, with the imported values filled in)
- LAN access (switch it on deliberately on the machine it exposes)
- consent to share fingerprints with the Engram network

### Import

Choose a settings file and Engram shows every setting in it before anything changes:

| Group | Meaning | Ticked by default |
|-------|---------|-------------------|
| **Changes** | Differs from what this install has | Yes |
| **Check before applying** | A server Engram sends keys or data to (TheDiscDB URL, local AI URL, fingerprint server, Discord webhook, of which only the host is shown) or a program it runs (MakeMKV, FFmpeg, fpcalc). A file from someone else could point these somewhere you did not choose | No |
| **Not found on this machine** | A folder or program path that does not exist here. Applying a folder creates it on this machine, so tick it only if that is where you want it | No |
| **Network paths (not checked)** | A `\\server\share` path. Engram does not open network paths from an imported file, so it cannot say whether the share is there | No |
| **Invalid** | Fails the same checks as saving in Settings (a bad naming placeholder, an internal webhook address, an unwritable library folder); the reason is shown | Cannot be ticked |
| **Unchanged** | Already the same here | No |
| **Not recognized** | Not a setting this version imports (a newer Engram's setting, or one of the per-install settings above); skipped | No |

Keys and passwords show as **will be replaced**, never as values. Settings the file does not mention are left as they are, and a blank key in the file never clears a stored one. **Apply** checks the ticked settings again and writes all of them or, if any is refused, none.

Both export and import are reachable from the machine running Engram, and from other devices only when LAN access is on.

## Configuration Fields

### Paths

| Field | Description | Default |
|-------|-------------|---------|
| `staging_path` | Temporary directory for ripped files | *(set during wizard)* |
| `library_movies_path` | Movie library root directory | *(set during wizard)* |
| `library_tv_path` | TV show library root directory | *(set during wizard)* |
| `makemkv_path` | Path to `makemkvcon` executable | *(auto-detected)* |
| `ffmpeg_path` | Path to `ffmpeg` executable | *(auto-detected)* |

### API Keys

| Field | Description | Notes |
|-------|-------------|-------|
| `makemkv_key` | MakeMKV registration key | Redacted in API responses |
| `tmdb_api_key` | TMDB Read Access Token (v4) | Redacted in API responses |

### Matching & Processing

| Field | Description | Default |
|-------|-------------|---------|
| `max_concurrent_matches` | Parallel episode-matching (ASR) tasks | `2` |
| `matcher_min_confidence` | Minimum confidence to auto-accept an episode match | `0.6` |
| `enable_gpu_acceleration` | Run transcription on an NVIDIA GPU (opt-in; downloads the CUDA runtime) | `false` |
| `conflict_resolution_default` | File conflict handling | `"ask"` |
| `makemkv_min_title_length` | MakeMKV's minimum title length, in seconds (`--minlength`) | `120` |

`makemkv_min_title_length` is passed to MakeMKV on every scan, rip and backup.
Titles shorter than it are hidden by MakeMKV and never reach Engram, so lower it
(Settings, **Minimum Title Length**) if a disc's specials or featurettes run under
two minutes. `0` shows every title, including menu loops and logos.

`max_concurrent_matches` is the main matching-throughput knob. It's clamped to your hardware and
takes effect on restart — see [Performance & Hardware](../guide/performance.md#concurrency-tuning)
for how to tune it for CPU vs GPU and bulk imports.

`enable_gpu_acceleration` is best toggled from **Settings → Matching → GPU Acceleration** rather than
edited directly, since enabling it triggers the one-time CUDA-runtime download. See
[GPU acceleration](../guide/performance.md#gpu-acceleration-faster-whisper-asr).

The `conflict_resolution_default` field accepts one of four values:

- `"ask"` -- prompt via the review queue (default)
- `"skip"` -- skip files that already exist in the library
- `"overwrite"` -- replace existing files
- `"rename"` -- keep both by writing a numbered `(vN)` variant

### AI-Powered Title Resolution

`ai_identification_enabled` (default: `false`) — when enabled, Engram sends the disc volume label and any collected metadata to your configured AI provider to help resolve ambiguous or unrecognised disc titles.

| Field | Description | Notes |
|-------|-------------|-------|
| `ai_identification_enabled` | Enable AI-assisted disc title resolution | Requires `ai_provider`, plus `ai_api_key` for a hosted provider |
| `ai_provider` | AI provider to use | Hosted: `anthropic`, `openai`, `openrouter`, `gemini`. Local: `ollama`, `lmstudio` |
| `ai_api_key` | API key for the selected provider | Redacted in API responses. Not needed for a local provider |
| `ai_model` | Model override | Blank uses Engram's default for the provider. Set this when your key has no access to that default. **Required** for a local provider, which has no default |
| `ai_local_base_url` | Address of a local AI server | Local providers only. Blank uses the provider's conventional port |

See [Local AI](#local-ai-ollama-and-lm-studio) to run this against your own machine instead of a paid API.

#### Ask the AI when identification is unsure

`ai_identity_suggestions` (default: `false`) — when a disc stops for its identity, the AI
picks what the disc is from a list of TMDB matches, and its pick is offered on the disc's
card and its review page. Title resolution above only runs when TMDB finds nothing; this
runs when TMDB found something but Engram isn't sure it is right. It starts when:

- identification parks the disc for review (for example "TMDB suggests tv but heuristics
  strongly suggest movie"),
- a disc rips while a **Confirm title** question is open (an unconfirmed identity or a
  same-name collision), or
- a movie is held because its length doesn't match the chosen movie (see
  [Movie length check](#movie-length-check)).

The AI is sent the volume label, the track names MakeMKV read from the disc (which often
name the film, such as "Harry Potter and the Deathly Hallows - Part 1"), each track's
length and chapter count, Engram's current guess and why it is unsure, and up to 10 TMDB
candidates, movies and shows, found by searching the track name, the label (with
`P1`/`PT1` read as "Part 1" and season/disc markers dropped) and the current guess. Each
candidate carries its year and either its runtime or its number of seasons. The AI must
answer with one of those candidates (any other id is ignored), a season for a show, a
confidence and a one-sentence reason. The review page then shows, for example, "AI
suggests Harry Potter and the Deathly Hallows: Part 1 (2010) · movie · 96% sure" with the
reason and a **Use suggestion** button, which re-identifies the disc just as **Wrong
title?** would. The check runs in the background; if the AI is down or unsure, nothing
is shown and the disc waits as before.

With `ai_auto_accept` on as well, a pick is applied without waiting when the AI is at
least 90% sure and the pick fits the disc: a movie's TMDB runtime must be within 8
minutes under or 12 minutes over the feature (a movie with no runtime is never applied),
and a show must have the season picked. Otherwise the pick stays a suggestion. Needs
`ai_provider`, plus `ai_api_key` for a hosted provider, and a TMDB key.

### AI-Powered Episode Matching

`ai_episode_matching_enabled` (default: `false`) — when enabled, low-confidence TV episode matches are sent to your configured AI provider with the season's TMDB synopses for a suggested episode. Always surfaces through the [review queue](../guide/review-queue.md); never auto-organizes. Shares `ai_provider`/`ai_api_key` with [AI-Powered Title Resolution](#ai-powered-title-resolution).

See the [LLM Episode Matcher guide](../guide/llm-episode-matcher.md) for accuracy expectations and provider recommendations (Gemini Flash-Lite is best on this task).

`ai_match_evidence` (default: `false`) — with episode matching on, the AI must quote the transcript lines behind its pick, may answer that it is unsure, and sees the episodes in shuffled order. Engram checks each quote against the transcript and holds a pick with no real quote to 50% confidence. See [Make the AI show its evidence](../guide/llm-episode-matcher.md#make-the-ai-show-its-evidence).

`ai_auto_accept` (default: `false`) — a track episode matching is unsure about takes the AI's pick instead of going to review and the deep re-match, when the AI is at least 90% sure with a runner-up at 10% or less, quoted a line found in the transcript, TheDiscDB does not name another episode, and no other track already has it. See [Accept a confident AI match without review](../guide/llm-episode-matcher.md#accept-a-confident-ai-match-without-review). With [Ask the AI when identification is unsure](#ask-the-ai-when-identification-is-unsure) on, it also applies a disc identity the AI is sure of when it fits the disc.

### Local AI (Ollama and LM Studio)

Both AI features above can run against a model on your own machine instead of a
paid hosted API. Two servers are supported, and they work the same way because
they expose the same OpenAI-compatible interface.

**No API key is required.** The key field is hidden when a local provider is
selected.

#### Setup

1. Start your server:
    - **Ollama:** run `ollama serve`, then pull a model with `ollama pull llama3.1:8b`.
    - **LM Studio:** open the Developer tab, load a model, and start the server.
2. In Engram, open **Settings → Data sharing → AI assistance**, enable AI
   identification, and choose **Ollama (local)** or **LM Studio (local)**.
3. Leave **Server Address** blank to use the default:

    | Provider | Default address |
    |----------|-----------------|
    | Ollama | `http://localhost:11434/v1` |
    | LM Studio | `http://localhost:1234/v1` |

    Set it only if your server runs on another port, or on another machine on
    your network.
4. Pick a model from the **Model** dropdown. The list is read from your server,
   so it only populates once the server is running. Unlike the hosted providers
   there is no default model, because the answer depends on what you installed.
5. Click **Test Connection** to confirm Engram can reach it.

#### Choosing a model

Any instruction-tuned model in roughly the 7B-14B range works well. Both tasks
ask for a small JSON reply, so reasoning-heavy or very large models cost a lot
of time for little benefit.

The dropdown lists everything the server offers, including embedding models
(names containing `embed`). Those cannot answer chat requests; pick an
instruction-tuned model instead. Neither server's model list distinguishes the
two, so Engram cannot filter them for you.

#### Performance

Set **Max Concurrent Matches** to 1 in *Preferences → Matching*. A local server
has one GPU or CPU, so parallel requests queue rather than overlap, and several
large contexts at once can exhaust VRAM. Engram shows a reminder in Settings
when a local provider is selected with concurrency above 1; it does not override
your setting.

The first request after loading a model is slow. LM Studio loads weights on
demand, which can take 30-60 seconds before any text appears. Engram allows up
to five minutes for a local response, so this is expected rather than a failure.

#### Troubleshooting

| Message | Cause |
|---------|-------|
| `Could not reach Ollama at ...` | The server is not running, or the address is wrong |
| `'<model>' is not installed on this server` | The model is not pulled (Ollama) or not downloaded (LM Studio). The message lists what is available |
| `Select a model first` | Local providers have no default; pick one from the dropdown |

!!! note "Why Engram checks the model list before testing"
    LM Studio answers a request for an unknown model by silently serving
    whichever model is currently loaded, returning HTTP 200 with no warning. A
    typo would otherwise pass the connection test and then quietly matter at
    match time, so Engram verifies the model against the server's own list
    first.

### Extras Policy

Controls how bonus content (behind-the-scenes, deleted scenes, etc.) is handled during organization:

| Field | Description | Default |
|-------|-------------|---------|
| `extras_policy` | How to handle extras (`"keep"`, `"skip"`, `"ask"`) | `"keep"` |

With `"skip"`, TV tracks that are clearly too short to be episodes are skipped
**before ripping**, so they never take up rip time. A track is skipped only when
every available signal agrees it is short:

- **TMDB:** it runs more than 5 minutes under the season's shortest episode runtime.
- **The disc itself:** it is under half the length of the disc's main group of
  similar-length tracks (under 40% when TMDB runtimes are unavailable).

There is no fixed minute cutoff, so shows with short episodes (11-minute cartoons)
are not affected. Skipped tracks stay on the dashboard card with the reason, and
**UN-SKIP** puts one back in the rip queue as long as it has not been ripped yet.
Anything that slips through is still caught after ripping, when its length is checked
against the episode runtimes and it is discarded as an extra.

With `"keep"` or `"ask"`, every track is ripped so extras can be filed or reviewed
(apart from [duplicate titles](#duplicate-titles), when that setting is on).

#### Movie discs

The policy applies to movie discs too. Engram never drops a title that could be
the movie itself: every feature-length cut (theatrical, extended, director's cut)
is always ripped.

| Policy | Before ripping | After ripping |
|--------|----------------|---------------|
| `"keep"` | Every title is ripped. | The feature is filed; every other title goes to the movie's `Extras/` folder. |
| `"skip"` | Titles that cannot be the feature are skipped (see below). | Any non-feature title that was still ripped is discarded instead of filed. |
| `"ask"` | Every title is ripped. | The disc waits in the Review Queue. Discard any extras you don't want, then **Select** the feature; the extras you kept go to `Extras/`. |

Under `"skip"`, a title is skipped before ripping when:

- **TheDiscDB** knows the disc and tags a different title as the main movie, or
- it is shorter than the movie-length floor (`analyst_movie_min_duration`, 80
  minutes by default) while at least one title on the disc is longer. A disc with
  nothing that long (a short film) is ripped whole and sorted out afterwards.

As with TV, skipped titles stay on the dashboard card with the reason and can be
**UN-SKIP**ped until the rip reaches them.

#### Duplicate titles

| Field | Description | Default |
|-------|-------------|---------|
| `skip_duplicate_titles` | Skip a Blu-ray title that repeats another title's video | `false` |

Many Blu-rays list an episode twice: as the playlist the menu plays (`00802.mpls`,
with chapters) and as the bare clip that playlist plays (`00047.m2ts`, without).
MakeMKV reports both, and ripping both copies the episode twice.

With **Skip duplicate titles** on (Settings, under Naming & extras), the second
listing is skipped **before ripping**, whatever the extras policy. It is off by
default, which rips every listing.

Two titles count as one video only when they play the same clips in the same
order and have the same runtime and the same exact size. The listing with chapters
is kept, or the one TheDiscDB names when it knows the disc. The other stays on the
dashboard card as "Same video as title N" and can be **UN-SKIP**ped like any
skipped track. DVD titles are never compared this way.

#### Episodes printed on a disc

| Field | Description | Default |
|-------|-------------|---------|
| `disc_episode_entry` | Show **Episodes on disc** on a TV disc's card | `false` |

Box sets print each disc's season and episodes on the disc or its sleeve. With
this on, a TV disc's card has an **Episodes on disc** button: type in the season
and the first and last episode while the disc rips, and its tracks are matched
only to those episodes. A track can't then land on an episode from another disc
of the set, and the AI matcher is offered only those episodes.

The first and last episode are picked from the season's episode list, by number
and name. Before you pick, they show the season's first and last episode, and a
line below gives the season's range ("Season 1 has 13 episodes: E01 · … to
E13 · …"), so you can check you have the right season. Episodes another disc of
the show already filed to the library are marked **✓ have** with that disc, and
episodes a track on this disc is already matched to are marked **✓ on this
disc**. Change the season and the list follows. If the list can't be looked up, you type the numbers instead.

A stretch of a track whose best match is an episode outside the range doesn't
count towards any episode, so a track that isn't one of them goes to review
rather than being matched to the nearest one. Tracks matched before the range
was typed in keep their match. Changing the season here re-identifies the disc
with the new season, the same as **Wrong title?**. Use the numbers printed on the
disc; for a show matched with TheTVDB numbering, use TheTVDB's numbers.

#### Original version of a film

| Field | Description | Default |
|-------|-------------|---------|
| `skip_alternate_versions` | Skip a localized version of the film, keeping the original | `false` |

Some discs hold the film once per language: playlists of the same length that play
the same clips for the film itself and swap the scenes with on-screen text, such as
a localized title card or opening crawl. Their audio and subtitle tracks are often
identical, so the playlists cannot be told apart by language.

The original is the odd one out. It plays text clips of its own, while the localized
versions swap in replacement clips that they share with each other (usually plus one
clip of their own, that language's title). Engram gives a verdict only when there are
three or more versions of one length that share the film's clips, exactly one of them
plays only clips of its own, and every other one shares a replacement clip.

Some discs give every language its own text clips and also vary a second clip, such as
two end-credit clips each used by several languages. Then every version shares a clip
with another and none is the odd one out. In that case the original is the one version
that plays its clips in the order they sit on the disc, because a disc is authored with
the film's clips in order and the localized replacements after them. If no version, or
more than one, plays in order, there is no verdict.

Other discs give every language nothing but its own text clip in front of the one film
clip, so every version stands alone. For a feature-length film the same play-order rule
decides, when exactly one of three or more versions plays in disc order.

When the clips cannot decide (only two languages, or every version in disc order),
Engram guesses the lowest-numbered playlist, which is where studios put the original.
A guess needs feature-length versions of one length that share the film's clips, each
with a clip of its own, on a disc that is not a TV disc. It is marked **PROBABLY
ORIGINAL** and is the suggested track on the movie review page, but it is only a guess:
nothing is skipped because of it, and the other versions stay there to pick instead.

With **Rip only the original version of a film** on (Settings, under Naming & extras),
the alternates of a verdict (never of a guess) are skipped **before ripping** and stay on the dashboard card as
"Alternate version of title N, likely localized", ready to **UN-SKIP**. When TheDiscDB
names an alternate as the feature, its word wins and every version is left alone.
With [Track details](#display-preferences) on, the versions are marked **LIKELY
ORIGINAL** and **ALT VERSION** on the dashboard and the movie review page, whether or
not the setting is on.

#### Movie length check

| Field | Description | Default |
|-------|-------------|---------|
| `warn_movie_runtime_mismatch` | Hold a movie for review when its feature's length is far from the chosen movie's runtime | `false` |

A movie disc identified as the wrong film is easy to miss: the Deathly Hallows Part 1
disc picked as Part 2 files a 146-minute feature under Part 2's name. With **Check a
movie's length before filing it** on (Settings, under Naming & extras), Engram compares
the feature it is about to file with the chosen movie's runtime on TMDB. When the
two differ by more than 5 minutes or 5% of the runtime, whichever is more, the disc is held
in the Review Queue, whether or not **Review every disc before organizing** is on, and
the movie review page says, for example, "Feature is 146 min; Harry Potter and the
Deathly Hallows: Part 2 runs 130 min on TMDB."

The window is lopsided because TMDB lists the theatrical runtime: a feature well under
it is suspect, while extended cuts run longer. An extended cut more than 12 minutes
over is still held, and **Select** files it as usual; a wrong movie is fixed with
**Wrong title?**, and the check runs again for the new identity. No warning is given
when the movie has no TMDB id or runtime, or the lookup fails.

#### Movie dialogue check

| Field | Description | Default |
|-------|-------------|---------|
| `movie_dialogue_check` | Before filing a movie, check its identity against the feature's dialogue and hold it for review when the dialogue clearly points to another movie | `false` |

Movies are identified from the disc's label, which can be misleading: a
`FANTASTIC_BEASTS` disc can match the documentary of the same name. With **Check a
movie against its dialogue before filing it** on (Settings, under Naming & extras),
Engram transcribes three 90-second clips of the feature, at about 30%, 50% and 70%
through, with the same speech-to-text TV matching uses. It then compares them with a
short list of TMDB movies (the chosen one, any same-name candidates and a search on the
label): which characters' names are heard, what the AI thinks if an AI provider is set
up, and whose runtime fits the feature.

When the dialogue clearly points to a different movie, the disc is held in the Review
Queue with a reason such as "The dialogue names Deckard, Tyrell and Rachael: this looks
like Blade Runner (1982), not Blade Runner 2049 (2017)." Fix it with **Wrong title?**
(the check runs again for the new identity) or file it anyway with **Select**. The
identity is never changed automatically. Little dialogue, another language, weak
evidence or any failure (FFmpeg, speech-to-text, TMDB, the AI) leaves the movie to be
filed as usual. The check adds a minute or two per movie and needs a TMDB key.

### Import Watch Folder

Engram can auto-ingest pre-ripped MKV files dropped into a watched folder. See the
[Import Watch Folder guide](../guide/import-watch-folder.md) for folder layouts and the full
workflow.

| Field | Description | Default |
|-------|-------------|---------|
| `import_watch_path` | Folder to watch for incoming MKV files (unset = disabled) | *(none)* |
| `import_destination_mode` | `"library"` files imports into your Movies/TV libraries; `"in_place"` organizes them inside the watch folder | `"library"` |
| `staging_watch_enabled` | Also auto-import folders dropped into the staging directory | `false` |

### Staging Cleanup

Controls when the staging directory is reclaimed after a job finishes. Watch-folder imports are
never deleted regardless of this setting (the source folder is yours). See
[sizing the staging directory](../guide/performance.md#sizing-the-staging-directory).

| Field | Description | Default |
|-------|-------------|---------|
| `staging_cleanup_policy` | `"on_success"`, `"on_completion"`, `"manual"`, or `"after_days"` | `"on_success"` |
| `staging_cleanup_days` | Retention period when policy is `"after_days"` | `7` |

### Drive Behavior

| Field | Description | Default |
|-------|-------------|---------|
| `auto_eject_enabled` | Eject the disc automatically when ripping finishes | `true` |

Disable `auto_eject_enabled` if you want to keep the disc in the drive after ripping — for example, to manually verify the output or to re-rip a title without re-inserting the disc. Applies to both normal rips and re-rips triggered from the review queue.

#### Stopping and holding a rip

| Field | Description | Default |
|-------|-------------|---------|
| `stop_track_enabled` | Show a **STOP** button on the track that is being ripped | `false` |
| `hold_before_rip` | After the scan, wait for **Start rip** instead of ripping at once | `false` |

Both are off by default, under Settings → Preferences.

**Stop control on a ripping track.** MakeMKV cannot pause a track or drop one from a
running rip, so **STOP** ends the MakeMKV command that is ripping that track, discards
what was ripped of it and moves on to the next track. The button asks for a second
press (**DISCARD?**) before it acts. A stopped track ends skipped and cannot be
un-skipped; a stopped re-rip goes back to review, where it can be tried again.

**Hold before rip.** With this on, a scanned disc waits on its dashboard card with its
track list and a **Start rip** button, so tracks can be **SKIP**ped before anything is
read. A disc that is waiting for an answer about its title is unchanged, and answering
still starts its rip. Imports are never held.

#### Display preferences

These are saved in the browser, not on the server, so each browser (a desktop and a
phone, say) chooses for itself. All are under Settings → Preferences.

| Preference | What it does | Default |
|------------|--------------|---------|
| Background Animation | The falling-code animation behind the dashboard while a disc rips | on |
| Track details | Size, chapter count and source playlist or clip on a track that has not been ripped yet (and the source on the review page, movies included), what became of the track the earlier times the disc was ripped, and audio language boxes (EN, FR) next to each track's resolution; marks a film's likely original and alternate versions | off |
| Plain interface | Solid panels and bars, no background texture, glow or animation, and no dashboard side panel | off |
| Simple episode review | The TV review page as one list of the ripped tracks, with one picker per track and one button | off |

With **Simple episode review** on, reviewing a TV disc comes down to one list.
Every track that was ripped has a single picker: an episode, **Extra** (keep it
as bonus content) or **Discard** (delete the rip). The page's one button reads
**Choose N more** until every ripped track has a choice, and takes you to the
next one that needs it; then it reads **Proceed** and files the disc. Two tracks
given the same episode are flagged on both rows and hold the button back too.

Tracks that were skipped and never ripped are not in the list. A line under it
says how many there are and shows them, marked **Not ripped**, when opened.

A track whose rip stopped part-way, usually because the disc is dirty or
damaged, has no file to give an episode to. It stays in the list, because the
disc cannot be filed until it is dealt with: its row reads **Did not rip**,
gives the reason, and offers **Re-rip this title** (clean the disc and put it
back in) or the one choice **Leave this track out**. A track that failed
outright waits on nothing and is shown under the list as **Failed**, so a
missing episode is not mistaken for a finished one.

Under the tracks is the whole season, one line per episode, so you can see
what a disc adds and what is still missing. Each line says where the episode
stands: **Track #N** (a track of this disc is set to it), **In library** with
the disc that filed it (another disc of the show, or a track of this one),
or **Unclaimed**. The list follows your choices as you make them. An episode
another disc has already filed is marked **in library** in the picker too, and
a track set to one is flagged in yellow, since filing it would put the same
episode in the library twice. The line above the list adds the season up and
folds it away.
Everything else the usual page offers is still there: tapping a track's name
opens its candidates, playback, AI match and re-match under the row, and
**Save and finish later** and **Re-match all** sit under the list. A disc that
has not been ripped yet (it is waiting for its name, or held before the rip)
keeps the usual page.

### Disc Backup

| Field | Description | Default |
|-------|-------------|---------|
| `backup_before_rip` | Copy the whole disc to a separate folder first, then extract from that copy | `false` |
| `backup_path` | Where those copies go | (empty) |

With this on, Engram writes a full decrypted MakeMKV copy of each disc under
`backup_path` after identifying it, then extracts your MKVs from that copy
instead of from the drive. Three things change:

- **The disc is read once, sequentially**, instead of once per title. That is
  much gentler on a scratched or fragile disc.
- **The disc comes out of the drive as soon as the copy finishes**, not when the
  whole rip finishes, so you can swap discs sooner.
- **You keep the copy.** Engram never deletes a completed backup. It is yours to
  move to a preservation server or re-import later.

The cost is time and space: a Blu-ray backup is typically 25 to 50 GB and adds a
full pass over the disc before extraction starts.

Backups mirror your library layout, so the shelf browses the way your library
does:

```
backups/
  Movies/
    Inception (2010)/
  TV/
    Frasier/
      Season 01/
        S01D01/
  Unidentified/
    THE_SWEETEST_THING/
```

The folder names come from your own naming settings, so if you customise
`naming_movie_format` or `naming_tv_show_format` the backups follow.

If anything prevents a backup (no folder configured, not enough free space, a
disc MakeMKV cannot address, or a copy that fails partway) **Engram rips
directly from the drive instead and tells you why on the job card.** Turning
this on cannot make a disc less likely to finish.

You can also point the **Import** button at a backup you already have. A folder
containing `BDMV` or `VIDEO_TS`, or an `.iso` file, is recognised as a disc
image and run through the normal scan, identify, rip, match and organize
pipeline. Point it at a whole shelf of backups and it queues one job per disc.

### Naming Conventions

Out of the box, organized files follow these patterns:

- **Movies**: `Movies/Name (Year)/Name (Year).mkv`
- **TV Shows**: `TV/Show/Season XX/Show - SXXEXX.mkv`

Both patterns are configurable under **Settings → Preferences → Naming & extras**. (The season
and episode formats appear once you set Naming Convention to Custom.) Formats are Python format
strings, and any placeholder that turns out to be empty takes its surrounding group with it, so
a movie with no known year is filed as `Blade Runner`, never `Blade Runner ()`.

#### Movie naming

| Setting | Default | Placeholders |
|---------|---------|--------------|
| Movie Folder Format | `{title} ({year})` | `{title}`, `{year}`, `{tmdb_id}` |
| Movie Filename Format | blank | `{title}`, `{year}`, `{tmdb_id}`, `{edition}` |

Leaving the filename format blank means "reuse the folder format", so customizing the folder
carries through to the file and the two cannot drift apart:

```
Folder format "{title} - {year}", filename blank
  -> Movies/Blade Runner - 1982/Blade Runner - 1982.mkv
```

When a movie has an edition (chosen in the review queue), Engram appends the Plex
`{edition-...}` tag to the inherited filename, because Plex reads the edition off the file
rather than the folder:

```
Movies/Blade Runner (1982)/Blade Runner (1982) {edition-Final Cut}.mkv
```

Setting an explicit filename format takes full control and turns off both the inheritance and
the automatic edition tag.

#### TV naming

| Setting | Default | Placeholders |
|---------|---------|--------------|
| Show Folder Format | `{show}` | `{show}`, `{year}`, `{tmdb_id}` |
| Season Folder Format | `Season {season:02d}` | `{season}` |
| Episode Filename Format | `{show} - S{season:02d}E{episode:02d}` | `{show}`, `{season}`, `{episode}`, `{year}`, `{tmdb_id}`, `{episode_title}` |

#### Episode titles in file names

Add `{episode_title}` to the Episode Filename Format to put the episode's name in the file name:

```
Format "{show} - S{season:02d}E{episode:02d} - {episode_title}"
  -> TV/Breaking Bad/Season 01/Breaking Bad - S01E05 - Gray Matter.mkv
```

The default format has no title, so nothing changes until you add the placeholder. Details:

- **Unknown titles drop cleanly.** If Engram cannot find a title (no TMDB or TheTVDB data, or the
  episode has no name yet), the placeholder is removed together with the separator next to it,
  so you get `Breaking Bad - S01E05`, never `Breaking Bad - S01E05 - `.
- **Same numbering as the episode.** The title comes from the catalogue the job's episode
  numbers use: TMDB normally, TheTVDB when you chose TheTVDB order for the show.
- **Tracks holding several episodes** list every title joined with ` & `, for example
  `Show - S01E01-E02 - Title 1 & Title 2.mkv`. Titles that are exactly the same (ignoring case)
  appear once. `&` is a legal file name character on Windows, Linux and macOS.
- **File name safe.** Characters that cannot appear in a file name (`: ? " < > | * / \`) are
  removed (`Who: What?` becomes `Who What`), and a title is cut at 100 characters.
- **Library folder tools.** Already-filed episodes keep their old names. If you turn the
  placeholder on and then re-organize an episode, the new, titled file sits beside the old one.

#### Letting same-name titles coexist

Two different shows or movies can share a name (Frasier 1993 and Frasier 2023). Adding the id
tag your media server expects keeps them in separate folders and stops the server from merging
them:

- **Plex**: `{title} ({year}) {{tmdb-{tmdb_id}}}` (or `{show} ...` for TV)
- **Jellyfin**: `{title} ({year}) [tmdbid-{tmdb_id}]`

The doubled braces in the Plex form are how a literal `{` is written in a format string.

## Configuration Flow

```
User edits config in Config Wizard / Settings page
  |
  v
PUT /api/config
  |
  v
Update AppConfig in database
  |
  v
JobManager reloads config on next operation
  |
  v
Components use updated settings
```

## Validation

Configuration is validated at multiple levels:

- **Pydantic models** -- type checking and required fields
- **API routes** -- path existence checks, MakeMKV license validation
- **Validation endpoints** -- `POST /api/validate/makemkv`, `POST /api/validate/ffmpeg`, `GET /api/detect-tools`
- **JobManager** -- pre-flight checks before starting any job

API keys are **redacted** (masked as `"***"`) in `GET /api/config` responses. The `PUT /api/config` endpoint accepts new values but never returns sensitive fields in the response.
