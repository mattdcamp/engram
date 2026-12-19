# LLM Episode Matcher

An opt-in fallback for TV episode identification. When Engram's primary audio-fingerprint matcher can't confidently identify which episode a ripped disc title is, the LLM matcher sends the cleaned transcript plus the candidate season's TMDB synopses to your configured AI provider, and surfaces a suggested episode through the review queue. **The LLM never auto-organizes** — every suggestion requires your confirmation.

## When it runs

**Automatically**, when:

- TV-content matching is needed,
- The primary audio-fingerprint matcher returns confidence < 0.7 (or no match),
- `ai_episode_matching_enabled` is on and you've configured an AI provider,
- The season is known from the disc volume label.

**On demand**, via the **Try AI match** button on any title in the review queue.

The button first transcribes the whole track, which can take a few minutes,
then sends the transcript to the AI. While it works, the button and the track's
row say which step is running and for how long: **Preparing audio · 0:12**,
**Extracting audio · 0:20**, then **Transcribing 37% · 1:42**, then
**Asking AI · 0:08**. A track that was transcribed before skips straight to the
AI step. The check keeps running if you reload or leave the page, and a
reloaded page shows its progress again.

Matching after a rip shows its steps the same way, with a spinner on the track
that is being worked on: **Checking fingerprint** (when fingerprint
identification is on), **Reading subtitles**, **Loading speech model**, then
**Transcribing samples 40%** while it transcribes short samples across the
track and compares each with the subtitles. If the samples do not settle it,
the whole-file steps above follow, and **Asking AI** when the AI fallback is on.
The step comes from the server, so a track waiting its turn shows no spinner,
and the spinner goes when the track is matched or fails.

**Several tracks at once.** In review, tick the tracks (or **Select all**) and
choose **Ask the AI**. Each check transcribes a whole track, so they take
turns: as many run together as **Concurrent matches** allows (Settings), and
the rest wait. Every ticked row says where it stands from the start:
**Queued** while it waits, then its step with a spinner while it is worked on.
A row clears when its own check ends, with the suggestion or the reason there
was none, while the others carry on. A line above the tracks counts the run:
**AI check: 3 of 12 done · 2 working · 7 queued**. A track that already has a
suggestion keeps it and counts as done at once. Reloading the page forgets the
"of 12", but the rows and the working and queued counts come back.

**A double-length track.** A track much longer than the season's usual episode
(1.6 times or more) may hold two episodes back to back: a two-part story joined
into one file, say. For such a track the AI is told how long the file runs and
may answer with both: **Suggests S04E01-E02**, with the note **One track holding
2 episodes in a row.** Accepting it sets the track to the pair, the same as
choosing the first episode and **+ Also covers** by hand. The run has to be
consecutive episodes of the season and no longer than the file can hold; with
**Make the AI show its evidence** on, it also needs a quote found in the
dialogue for an episode past the first, or the suggestion falls back to the
first episode alone. A track of ordinary length is asked the ordinary question.

After a suggestion is saved, the button changes to **Try AI again**. Use it after
changing your provider or model in Settings to request a fresh suggestion. The
card shows the model requested for the saved suggestion. If the new attempt fails
or finds no confident match, Engram keeps the previous suggestion and displays
the new attempt's feedback. You still choose whether to accept a suggestion.

An AI result refresh preserves your unsaved episode, extra and skip choices.
If the disc identity, source file or assignment changes while matching runs,
Engram discards that attempt's result and asks you to try again. Manual matching
uses the disc's confirmed TMDB ID when one is available, so a same-named show
cannot replace the confirmed identity through a name search.

When the season can't be determined from the disc, the LLM matcher is skipped — accuracy collapses without season narrowing.

## Enabling it

1. Open **Settings** → **Preferences**.
2. Pick an **AI Provider**. For a hosted provider, paste your **API key**. For **LM Studio** or **Ollama**, set the local server URL and select an installed model; no API key is needed. These settings are shared with AI-Powered Title Resolution (if you've enabled that).
3. Check **AI-Powered Episode Matching (TV)**.
4. For hosted providers, optionally set **Model** or leave it blank to use Engram's default. Local providers require a model selection.

Use **Test Connection** after step 2 — it runs a real completion against the
provider, so it catches a key that cannot reach the model before a disc does.

See [Configuration](../getting-started/configuration.md) for the full settings reference.

### If your key can't reach the default model

Not every key has access to every model. A Gemini key whose Google Cloud project
does not carry `gemini-2.5-flash-lite`, for example, gets an HTTP 404 rather than
an auth error, because Google resolves the credential *before* the model — so
reaching that error means the key itself is fine.

Engram reports this as "This key does not have access to the model Engram uses for
Gemini", then lists the models your key *can* use. Put one of those in the
**Model** field.

### Running behind a reverse proxy

**Test Connection** is restricted to the machine running Engram, because each
press spends money on your key. In Docker or any reverse-proxied deployment the
request arrives from the proxy rather than from loopback, so the button reports
that LAN access is required. Enable **Allow LAN access** in Settings → Network to
use it from another device.

## Provider recommendation

**Gemini Flash-Lite** has the best accuracy/$ on this task in our internal evals (66-73% top-1 vs ~49% for Anthropic Haiku 4.5 on a comparable dataset). Get a free-tier key at <https://aistudio.google.com/apikey>.

Anthropic, OpenAI, and OpenRouter also work and remain useful for [AI-powered title resolution](../getting-started/configuration.md), so you don't need to switch providers if you've already configured one of those.

## Accuracy expectations

The LLM matcher relies on the distinctiveness of TMDB synopses, so accuracy varies sharply by show type.

| Show category | Typical accuracy | Examples |
|---|---|---|
| Episodic / procedural with distinct plots | 90-100% | Star Trek: TNG, Arrow, Breaking Bad, Adventure Time, 9-1-1 |
| Mixed serialized/episodic | 60-80% | The Expanse, Anne with an E, AHS |
| Framing-device serialization (synopses overlap) | 25-35% | 13 Reasons Why, All of Us Are Dead, Arcane |

In all cases the suggestion lands in the review queue — accuracy mainly affects how many one-click confirmations you do vs. how many manual selections.

## Privacy

The cleaned dialogue transcript for the episode is sent over the network to your configured AI provider. If that matters to you, leave this feature off — it's disabled by default.

## Cost

Sub-cent per episode at Gemini Flash-Lite pricing. The free tier covers typical home use comfortably.

## Make the AI show its evidence

`ai_match_evidence` (default: `false`), the **Make the AI show its evidence**
checkbox under the episode matching option. Without it the AI names an episode
first and gives one sentence of reasons after, it cannot say it is unsure, and
"Try AI again" sends the identical request, so a second run tends to repeat the
first rather than check it. With it on:

- The AI first quotes two to four transcript lines that point to an episode,
  compares its top two candidates, and only then picks. It may answer that it
  is unsure, which shows as no confident match.
- Engram looks for every quote in the transcript (ignoring case, punctuation
  and spacing, not wording). The review page lists the quotes with ✓ or ✗, and
  a pick with no real quote of its own is held to 50% confidence and flagged.
- The episode list is shuffled on every run, so "Try AI again" is a fresh look.

The prompt never includes the episode you or the subtitle matcher chose.

## Accept a confident AI match without review

`ai_auto_accept` (default: `false`), the **Accept a confident AI match without
review** checkbox. When episode matching is unsure about a track, Engram asks
the AI as usual; with this on, the track takes the AI's pick instead of going to
review and the deep re-match, when all of these hold:

- the AI is at least 90% sure of the pick, and its runner-up at most 10%;
- at least one of its quotes for that episode was found in the transcript (the
  evidence check runs for this even with **Make the AI show its evidence** off);
- TheDiscDB, when it maps the track, names the same episode;
- no other track on the disc already has that episode.

The track then shows the AI source badge. A track the matcher refused (wrong
audio language, unreadable references) or that runs as long as two episodes
still goes to review, as does one the AI said holds several episodes, and any
track you re-match by hand. With **Always
review** on, the disc is still held for one confirmation before organizing.

## Confirmation requirement

Without **Accept a confident AI match without review**, suggestions always appear in the review queue with an **Accept AI suggestion** button. The LLM never writes to your library directly; you stay in control of what gets organized.
