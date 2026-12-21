/** The Settings screen's sections. Wording follows the old interface where it was good. */
import { useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { configKey, configQuery, localModelsQuery, removeTvdbKey, type Config } from '../api/settings';
import { AiCheck, DiscordCheck, FanartCheck, GpuPanel, JellyfinCheck, OpenSubtitlesCheck, PathCheck, TmdbCheck, ToolPathCheck, ToolsStatus } from './checks';
import { Group, NumberSetting, SecretSetting, SelectSetting, TextSetting, ToggleSetting } from './fields';
import { NAMING_PRESETS, presetOf, previewFormat } from './naming';

function useConfig(): Config {
    return useSuspenseQuery(configQuery()).data;
}

export function RippingSection() {
    return (
        <>
            <Group title="Before the rip">
                <ToggleSetting
                    field="hold_before_rip"
                    label="Hold before rip"
                    help="After a disc is scanned, wait with its track list and a Start rip button instead of ripping at once, so tracks can be skipped before anything is read. Imports are never held."
                />
                <ToggleSetting
                    field="skip_duplicate_titles"
                    label="Skip duplicate titles (Blu-ray)"
                    help="Many Blu-rays list an episode twice: as the playlist the menu plays and as the bare clip it plays. With this on, the second listing is skipped instead of ripped again. A skipped track can be un-skipped."
                />
                <ToggleSetting
                    field="skip_alternate_versions"
                    label="Rip only the original version of a film"
                    help="Some discs hold the film once per language, alike but for the scenes with on-screen text. When three or more such versions show which one the others came from, the others are skipped. A skipped version can be un-skipped."
                />
                <ToggleSetting
                    field="rip_only_missing"
                    label="Rip only what's missing"
                    help="Skip a track when Engram knows it is already in the library: the same track from this disc was added before and its file is still there, or TheDiscDB names an episode the library holds at the same quality or better. A skipped track can be ripped anyway before the rip starts."
                />
                <ToggleSetting
                    field="disc_episode_entry"
                    label="Type in the episodes printed on a disc"
                    help="Adds “Episodes on disc” to a TV disc’s card. Type the season and episodes the disc prints (say season 1, episodes 5 to 8) and its tracks are matched only to those."
                />
                <NumberSetting
                    field="makemkv_min_title_length"
                    label="Minimum title length"
                    help="MakeMKV ignores titles shorter than this. 120 is MakeMKV’s default; lower it for discs whose specials run under two minutes. 0 shows every title, menu loops included. Change it between discs."
                    min={0}
                    max={3600}
                    unit="seconds"
                />
            </Group>
            <Group title="While ripping">
                <ToggleSetting
                    field="stop_track_enabled"
                    label="Stop control on a ripping track"
                    help="Show a Stop button on the track being ripped. Stopping ends the current MakeMKV command, discards what was ripped of that track and moves on. A stopped track can’t be un-skipped."
                />
                <ToggleSetting
                    field="auto_eject_enabled"
                    label="Eject the disc when ripping finishes"
                    help="Turn off to keep the disc in the drive, to check it or rip it again. Then, after ejecting it yourself, wait a few seconds before inserting the next disc."
                />
            </Group>
        </>
    );
}

export function ReviewSection() {
    return (
        <Group title="Review before adding">
            <ToggleSetting
                field="always_review"
                label="Review every disc before adding it"
                help="Hold every disc for your confirmation, however confident the match. The matcher still pre-fills its best guess; you get the last word before anything moves into the library."
            />
            <ToggleSetting
                field="warn_movie_runtime_mismatch"
                label="Check a movie’s length before adding it"
                help="Hold a movie for review when its feature differs from the chosen movie’s runtime on TMDB by more than 5 minutes or 5%, whichever is more. Catches a disc added as the wrong movie, such as Part 1 identified as Part 2."
            />
            <ToggleSetting
                field="movie_dialogue_check"
                label="Check a movie against its dialogue before adding it"
                help="Listen to three short clips from the middle of the feature and compare what is said (character names, and the AI's reading if one is set up) with the movie Engram picked. If the dialogue clearly belongs to a different movie, the disc is held for review with the reason. Adds a few minutes before a movie is added."
            />
            <SelectSetting
                field="extras_policy"
                label="Extras"
                help="What to do with the bonus tracks on a disc."
                choices={[
                    { value: 'keep', label: 'Keep them (add to the library)' },
                    { value: 'skip', label: 'Skip them' },
                    { value: 'ask', label: 'Ask me on each disc' },
                ]}
            />
            <SelectSetting
                field="conflict_resolution_default"
                label="When a movie file already exists"
                help="What to do when the library already has a file of that name. TV episodes always ask."
                choices={[
                    { value: 'ask', label: 'Always ask me' },
                    { value: 'rename', label: 'Keep both (rename the new one)' },
                    { value: 'overwrite', label: 'Replace the old one' },
                    { value: 'skip', label: 'Skip the new one' },
                ]}
            />
            <SelectSetting
                field="episode_ordering_preference"
                label="Episode numbering"
                help="How TV episodes are numbered in new filenames. DVD order uses the disc release’s numbering when a show has one, else aired order. A show can be switched during review."
                choices={[
                    { value: 'aired', label: 'Aired order' },
                    { value: 'dvd', label: 'DVD order' },
                ]}
            />
        </Group>
    );
}

export function NamingSection() {
    const config = useConfig();
    const stored = presetOf(config.naming_season_format, config.naming_episode_format);
    // "Custom" is a choice on this screen only; it is what any non-preset pair reads as.
    const [customChosen, setCustomChosen] = useState(false);
    const preset = customChosen ? 'custom' : stored;
    const show = previewFormat(config.naming_tv_show_format || '{show}');
    const movieFolder = previewFormat(config.naming_movie_format || '{title} ({year})');
    const movieFile = config.naming_movie_file_format ? previewFormat(config.naming_movie_file_format) : movieFolder;
    return (
        <>
            <Group title="TV shows">
                <SelectSetting
                    field="naming_preset"
                    label="Naming convention"
                    help="Season folder and episode file names, the way your media server expects them."
                    value={preset}
                    choices={[
                        ...NAMING_PRESETS.map((p) => ({ value: p.id, label: p.label })),
                        { value: 'custom', label: 'Custom' },
                    ]}
                    toChanges={(id) => {
                        const chosen = NAMING_PRESETS.find((p) => p.id === id);
                        setCustomChosen(!chosen);
                        return chosen ? { naming_season_format: chosen.season, naming_episode_format: chosen.episode } : null;
                    }}
                />
                <TextSetting
                    field="naming_tv_show_format"
                    label="Show folder"
                    help="Placeholders: {show}, {year}, {tmdb_id}. {show} keeps your current folders. For same-name shows, Plex: {show} ({year}) {{tmdb-{tmdb_id}}}, Jellyfin: {show} ({year}) [tmdbid-{tmdb_id}]."
                    placeholder="{show}"
                />
                {preset === 'custom' && (
                    <>
                        <TextSetting field="naming_season_format" label="Season folder" placeholder="Season {season:02d}" />
                        <TextSetting
                            field="naming_episode_format"
                            label="Episode file"
                            help="Placeholders: {show}, {season:02d}, {episode:02d}, {episode_title}, {year}, {tmdb_id}."
                            placeholder="{show} - S{season:02d}E{episode:02d}"
                        />
                    </>
                )}
                <p className="break-all px-3 py-2 text-xs text-faint">
                    Example: {show}/{previewFormat(config.naming_season_format)}/{previewFormat(config.naming_episode_format)}.mkv
                </p>
            </Group>
            <Group title="Movies">
                <TextSetting
                    field="naming_movie_format"
                    label="Movie folder"
                    help="Placeholders: {title}, {year}, {tmdb_id}. Existing folders are never moved."
                    placeholder="{title} ({year})"
                />
                <TextSetting
                    field="naming_movie_file_format"
                    label="Movie file"
                    help="Leave blank to reuse the folder name; an edition is then added as Plex’s {edition-…} tag. A format here takes full control. Adds {edition}."
                    placeholder="Same as folder"
                />
                <p className="break-all px-3 py-2 text-xs text-faint">
                    Example: {movieFolder}/{movieFile}.mkv
                </p>
            </Group>
        </>
    );
}

export function FoldersSection() {
    const config = useConfig();
    const pathCheck = (value: string) => <PathCheck path={value} />;
    return (
        <>
            <Group title="Folders">
                <TextSetting
                    field="staging_path"
                    label="Staging folder"
                    help="Where discs are ripped to before they go to the library. Give it room: 10–50 GB."
                    check={pathCheck}
                />
                <TextSetting field="library_movies_path" label="Movies library" check={pathCheck} />
                <TextSetting field="library_tv_path" label="TV library" check={pathCheck} />
            </Group>
            <Group title="Staging cleanup">
                <SelectSetting
                    field="staging_cleanup_policy"
                    label="Delete staged rips"
                    help="A single Blu-ray rip can be 30–50 GB."
                    choices={[
                        { value: 'on_success', label: 'After they are added to the library' },
                        { value: 'on_completion', label: 'After the disc finishes, added or failed' },
                        { value: 'after_days', label: 'After a number of days' },
                        { value: 'manual', label: 'Never (I delete them myself)' },
                    ]}
                />
                {config.staging_cleanup_policy === 'after_days' && (
                    <NumberSetting
                        field="staging_cleanup_days"
                        label="Delete after"
                        help="Staged rips older than this are deleted."
                        min={1}
                        max={365}
                        unit="days"
                    />
                )}
            </Group>
            <Group title="Disc backup">
                <ToggleSetting
                    field="backup_before_rip"
                    label="Back up the disc before ripping"
                    help="Writes a full copy of each disc and extracts the titles from it, so the disc is read once. Each disc takes longer, and copies use tens of gigabytes apiece."
                >
                    <TextSetting
                        field="backup_path"
                        label="Backup folder"
                        help="One Blu-ray backup can be 40 GB or more. Backups are not cleaned up with staging."
                        check={pathCheck}
                    />
                </ToggleSetting>
            </Group>
        </>
    );
}

export function MatchingSection() {
    return (
        <>
            <Group title="Episode matching">
                <SelectSetting
                    field="max_concurrent_matches"
                    label="Episodes matched at once"
                    help="How many episodes are transcribed in parallel, capped to what the computer can do."
                    choices={[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ value: String(n), label: String(n) }))}
                    toChanges={(value) => ({ max_concurrent_matches: Number(value) })}
                />
                <GpuPanel />
                <ToggleSetting
                    field="enable_background_pretranscription"
                    label="Transcribe while discs wait for review"
                    help="Transcribes a waiting disc’s unresolved tracks in the background, so matching again after your review is near-instant."
                >
                    <ToggleSetting
                        field="pretranscribe_full_file"
                        label="Transcribe whole files"
                        help="Also transcribe each unresolved track end to end, not just samples. Roughly 5–10 minutes of GPU time per file."
                    />
                </ToggleSetting>
            </Group>
            <Group title="Stuck discs">
                <ToggleSetting
                    field="watchdog_enabled"
                    label="Move stuck discs along"
                    help="When a disc makes no progress for too long, Engram sends its unmatched tracks to review and moves on instead of leaving it stuck."
                />
            </Group>
        </>
    );
}

const AI_PROVIDERS = [
    { value: 'anthropic', label: 'Anthropic' },
    { value: 'openai', label: 'OpenAI' },
    { value: 'openrouter', label: 'OpenRouter' },
    { value: 'gemini', label: 'Google Gemini' },
    { value: 'ollama', label: 'Ollama (on your network)' },
    { value: 'lmstudio', label: 'LM Studio (on your network)' },
];
const AI_KEY_PLACEHOLDERS: Record<string, string> = {
    anthropic: 'sk-ant-…',
    openai: 'sk-…',
    openrouter: 'sk-or-…',
    gemini: 'AIzaSy…',
};
// Labels only; the server's ai_client.DEFAULT_MODELS decides.
const AI_DEFAULT_MODELS: Record<string, string> = {
    anthropic: 'claude-haiku-4-5-20251001',
    openai: 'gpt-4o-mini',
    openrouter: 'anthropic/claude-haiku-4-5-20251001',
    gemini: 'gemini-2.5-flash-lite',
};
const LOCAL_DEFAULT_URLS: Record<string, string> = {
    ollama: 'http://localhost:11434/v1',
    lmstudio: 'http://localhost:1234/v1',
};

export function AiSection() {
    const config = useConfig();
    const provider = config.ai_provider || 'anthropic';
    const providerLabel = AI_PROVIDERS.find((p) => p.value === provider)?.label ?? provider;
    const local = provider in LOCAL_DEFAULT_URLS;
    const inUse = config.ai_identification_enabled || config.ai_identity_suggestions || config.ai_episode_matching_enabled;
    const models = useQuery({ ...localModelsQuery(provider, config.ai_local_base_url), enabled: local && inUse });
    return (
        <>
            <Group title="What the AI helps with" help="Each sends the disc’s details or a transcript to the provider below.">
                <ToggleSetting
                    field="ai_identification_enabled"
                    label="Identify discs TMDB can’t"
                    help="When the TMDB lookup fails (obscure titles, abbreviations), ask the AI what the disc is."
                />
                <ToggleSetting
                    field="ai_identity_suggestions"
                    label="Ask the AI when identification is unsure"
                    help="When a disc stops for its identity, the AI picks from the TMDB matches and its pick is offered with a Use suggestion button."
                />
                <ToggleSetting
                    field="ai_episode_matching_enabled"
                    label="Ask the AI about episodes matching can’t place"
                    help="Sends the cleaned transcript and TMDB synopses for a suggested episode. Always confirmed in review unless auto-accept is on. Gemini Flash-Lite does this best."
                >
                    <ToggleSetting
                        field="ai_match_evidence"
                        label="Make the AI show its evidence"
                        help="The AI quotes the transcript lines that point to an episode and may say it is unsure. Engram checks every quote and lowers the confidence of a pick with no real quote."
                    />
                </ToggleSetting>
                {(config.ai_episode_matching_enabled || config.ai_identity_suggestions) && (
                    <ToggleSetting
                        field="ai_auto_accept"
                        label="Accept a confident AI pick without review"
                        help="An episode the AI is at least 90% sure of, with a quote Engram found, is used without review; with identity suggestions on, so is a disc identity that fits. “Review every disc” still holds the disc."
                    />
                )}
            </Group>
            {inUse && (
                <Group title="Provider">
                    <SelectSetting
                        field="ai_provider"
                        label="AI provider"
                        choices={AI_PROVIDERS}
                        // A model or address for one provider means nothing to another.
                        toChanges={(value) => ({ ai_provider: value, ai_model: '', ai_local_base_url: '' })}
                    />
                    {local ? (
                        <TextSetting
                            field="ai_local_base_url"
                            label="Server address"
                            help={`Leave blank for ${providerLabel}’s usual address.`}
                            placeholder={LOCAL_DEFAULT_URLS[provider]}
                            type="url"
                        />
                    ) : (
                        <SecretSetting
                            field="ai_api_key"
                            label={`${providerLabel} API key`}
                            setText="Key saved"
                            placeholder={AI_KEY_PLACEHOLDERS[provider]}
                        />
                    )}
                    <TextSetting
                        field="ai_model"
                        label="Model"
                        help={
                            local
                                ? models.data?.error
                                    ? `Couldn’t list the server’s models (${models.data.error}). Type the model name.`
                                    : 'Required. Pick one the server has, or type its name.'
                                : 'Optional. Leave blank for the default.'
                        }
                        placeholder={local ? 'model name' : AI_DEFAULT_MODELS[provider]}
                        suggestions={local ? models.data?.models : undefined}
                        check={(model) => (
                            <AiCheck provider={provider} model={model} baseUrl={config.ai_local_base_url} />
                        )}
                    />
                    {local && config.max_concurrent_matches > 1 && (
                        <p className="px-3 py-2 text-sm text-warn text-pretty">
                            Episodes matched at once is {config.max_concurrent_matches}. A local server answers one request
                            at a time, so parallel matches queue rather than run faster, and several can run out of video
                            memory. Consider 1 (in Matching).
                        </p>
                    )}
                </Group>
            )}
        </>
    );
}

export function MetadataSection() {
    const config = useConfig();
    const queryClient = useQueryClient();
    return (
        <>
            <Group title="TMDB">
                <SecretSetting
                    field="tmdb_api_key"
                    label="TMDB Read Access Token"
                    setText="Token saved"
                    help="Needed to identify shows and movies. The long token starting “eyJ…”, under API → Read Access Token in your TMDB account settings."
                    placeholder="eyJ…"
                    check={(typed) => <TmdbCheck typed={typed} />}
                />
            </Group>
            <Group title="OpenSubtitles" help="Optional. Subtitles for TV episode matching. Free accounts get 5 downloads a day.">
                <SecretSetting field="opensubtitles_api_key" label="API key" />
                <TextSetting field="opensubtitles_username" label="Username" />
                <SecretSetting
                    field="opensubtitles_password"
                    label="Password"
                    check={() => <OpenSubtitlesCheck />}
                />
            </Group>
            <Group title="TheTVDB" help="Optional. Lets a TV disc in review switch to TheTVDB’s episode numbering.">
                <SecretSetting
                    field="tvdb_api_key"
                    label="Your own API key"
                    setText="Your key"
                    notSetText={config.tvdb_configured ? 'Using the built-in key' : 'Not set'}
                    help="Leave blank to use the key built into Engram."
                    onRemove={{
                        label: 'Remove your TheTVDB key',
                        confirm: 'Engram goes back to its built-in key, if it has one.',
                        run: async () => {
                            const result = await removeTvdbKey();
                            queryClient.setQueryData<Config>(
                                configKey(),
                                (current) =>
                                    current && {
                                        ...current,
                                        tvdb_api_key: '',
                                        tvdb_configured: result.tvdb_configured,
                                    },
                            );
                        },
                    }}
                />
            </Group>
            <Group
                title="Artwork and collections"
                help="Art and collection files are written beside the media, for Jellyfin and Plex to read on their next scan. Choose art under Art."
            >
                <SecretSetting
                    field="fanart_api_key"
                    label="fanart.tv API key"
                    setText="Key saved"
                    help="Optional. Adds fanart.tv’s logos, clear art, disc art, banners and thumbs to the choices. A personal key from your fanart.tv account."
                    check={(typed) => <FanartCheck typed={typed} />}
                />
                <ToggleSetting
                    field="art_write_collection_on_add"
                    label="Write the collection for new movies"
                    help="When a movie is added to the library and TMDB lists it in a collection, write the collection beside it. Jellyfin groups it with Automatically add to collection on."
                />
                <ToggleSetting
                    field="art_fetch_on_add"
                    label="Fetch art for new titles"
                    help="When a title is added to the library, save the top-rated poster, backdrop and logo it doesn’t have yet. Art already there is never replaced."
                />
            </Group>
            <Group title="TheDiscDB">
                <ToggleSetting
                    field="discdb_enabled"
                    label="Look discs up on TheDiscDB"
                    help="Helps identify a disc. Episode matching still runs here; TheDiscDB’s episode order is only a fallback when matching is unsure. No key needed."
                />
            </Group>
        </>
    );
}

export function ToolsSection() {
    return (
        <Group title="MakeMKV and FFmpeg">
            <ToolsStatus />
            <TextSetting
                field="makemkv_path"
                label="MakeMKV program"
                help="Found automatically. To override, give the program itself (makemkvcon), not its folder."
                check={(value) => <ToolPathCheck tool="makemkv" path={value} />}
            />
            <TextSetting
                field="ffmpeg_path"
                label="FFmpeg program"
                help="Blank uses the FFmpeg on the system path."
                check={(value) => <ToolPathCheck tool="ffmpeg" path={value} />}
            />
            <SecretSetting
                field="makemkv_key"
                label="MakeMKV licence key"
                setText="Key saved"
                help="In MakeMKV under Help → Register. Without one, MakeMKV uses its beta key, which needs updating now and then."
            />
        </Group>
    );
}

export function JellyfinSection() {
    const config = useConfig();
    return (
        <Group title="Jellyfin" help="Optional. Tells Jellyfin when something is added and links each finished disc to it.">
            <TextSetting
                field="jellyfin_url"
                label="Server address"
                help="The address Engram calls. In Kubernetes, the service address."
                placeholder="http://jellyfin:8096"
                type="url"
            />
            <SecretSetting
                field="jellyfin_api_key"
                label="API key"
                setText="Key saved"
                help="Create one in Jellyfin under Dashboard → API Keys. Sent only to the saved server address."
                check={(typed) => <JellyfinCheck typed={typed} />}
            />
            <TextSetting
                field="jellyfin_public_url"
                label="Address for links"
                help="What your browser opens for Play in Jellyfin. Blank uses the server address."
                placeholder={config.jellyfin_url || 'https://jellyfin.example.com'}
                type="url"
            />
            {config.jellyfin_configured ? (
                <ToggleSetting
                    field="jellyfin_scan_after_add"
                    label="Scan Jellyfin after adding to the library"
                    help="Jellyfin scans its libraries shortly after a disc is added, instead of at its next scheduled scan. Adds close together make one scan. If Jellyfin is down, the add still goes ahead."
                />
            ) : null}
            {config.jellyfin_configured ? (
                <ToggleSetting
                    field="jellyfin_order_collections"
                    label="Keep Jellyfin collections in order"
                    help="Numbers the movies in each Jellyfin collection so every app lists them in order, Swiftfin included: story order where Wikidata has it (Star Wars Episode I first), otherwise release date. Runs in the background after each scan Engram asks for, and once when you turn this on."
                />
            ) : (
                <p className="px-3 py-2.5 text-sm text-muted">Scanning after an add needs a server address and an API key.</p>
            )}
        </Group>
    );
}

/** Alerts on a phone (Web Push): the master switch and one switch per event. Shown in the Alerts box. */
export function AlertSwitches() {
    return (
        <Group title="Send alerts">
            <ToggleSetting
                field="push_enabled"
                label="Alerts"
                help="Off: nothing is sent to any device. The devices stay on the list."
            >
                <ToggleSetting
                    field="push_notify_review"
                    label="A disc needs you"
                    help="Review needed, a question before the rip, or a disc held before the rip."
                >
                    <ToggleSetting
                        field="push_quick_approve"
                        label="Quick approve from the alert"
                        help="When one tap can add the disc, the alert opens a short screen with Add to library. Episodes already in the library are skipped, never replaced; anything that needs a look goes to the full review. On a computer the alert also has an Add to library button."
                    />
                </ToggleSetting>
                <ToggleSetting field="push_notify_completed" label="Added to the library" />
                <ToggleSetting field="push_notify_failed" label="Failed" />
            </ToggleSetting>
        </Group>
    );
}

export function NotificationsSection() {
    const config = useConfig();
    return (
        <>
            <Group title="Discord">
                <SecretSetting
                    field="discord_webhook_url"
                    label="Webhook URL"
                    setText="Configured"
                    help="Engram posts to this channel when a disc finishes. Create a webhook in the channel’s settings under Integrations."
                    placeholder="https://discord.com/api/webhooks/…"
                    check={() => (config.discord_webhook_url ? <DiscordCheck /> : null)}
                />
                <TextSetting
                    field="dashboard_base_url"
                    label="Engram’s address"
                    help="Where Engram is reachable on your network. When set, notifications link straight to the disc."
                    placeholder="http://192.168.1.50:8000"
                    type="url"
                />
                <TextSetting
                    field="discord_mention_review"
                    label="Mention on review"
                    help="Sent with the review notification so Discord pushes it to your phone: <@userid>, <@&roleid> or @here. Blank for none."
                />
            </Group>
            <Group title="Notify me when a disc">
                <ToggleSetting field="discord_notify_completed" label="Completes" />
                <ToggleSetting field="discord_notify_failed" label="Fails" />
                <ToggleSetting
                    field="discord_notify_review"
                    label="Needs review"
                    help="So a walk-away rip does not stall silently."
                />
                <ToggleSetting
                    field="discord_notify_ripped"
                    label="Finishes ripping"
                    help="As soon as Engram is done with the drive, before matching or review. Useful if you swap discs as they finish."
                />
            </Group>
        </>
    );
}
