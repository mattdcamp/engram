/**
 * The server's settings (`/api/config`) and the checks the Settings screen runs,
 * under readable names. Requests throw the server's error body (`{detail}`),
 * which `errorText` turns into words.
 */
import './queries';
import {
    detectToolsApiDetectToolsGetOptions,
    getAsrStatusApiAsrStatusGetOptions,
    getConfigApiConfigGetOptions,
    getConfigApiConfigGetQueryKey,
    listLocalModelsApiAiLocalModelsGetOptions,
} from './generated/@tanstack/react-query.gen';
import {
    disableGpuAccelerationApiAsrGpuDisablePost,
    enableGpuAccelerationApiAsrGpuEnablePost,
    removeTvdbApiKeyApiConfigTvdbApiKeyDelete,
    restartBackendApiRestartPost,
    restartStatusApiRestartStatusGet,
    testDiscordWebhookApiValidateDiscordWebhookPost,
    updateConfigApiConfigPut,
    validateAiApiValidateAiPost,
    validateFfmpegApiValidateFfmpegPost,
    validateJellyfinApiValidateJellyfinPost,
    validateMakemkvApiValidateMakemkvPost,
    validateOpensubtitlesApiValidateOpensubtitlesPost,
    validatePathApiValidatePathPost,
    validateTmdbApiValidateTmdbPost,
} from './generated/sdk.gen';
import type { ConfigResponse, ConfigUpdate } from './generated/types.gen';

export type {
    ConfigResponse as Config,
    ConfigUpdate,
    DetectToolsResponse,
    PathCheckResponse,
    ToolDetectionResult,
    ValidationResponse,
} from './generated/types.gen';

/** Every setting, with secrets redacted ("***" when set, "" when not). */
export const configQuery = () => getConfigApiConfigGetOptions();
export const configKey = () => getConfigApiConfigGetQueryKey();

/**
 * The body of a `PUT /api/config` that changes only `changes`.
 *
 * The server writes NULL into `import_watch_path` and `fingerprint_server_url`
 * when a body leaves them out (it cannot tell "omitted" from "cleared"), so
 * every save sends both back as last read unless the change is to them.
 */
export function configBody(current: ConfigResponse, changes: ConfigUpdate): ConfigUpdate {
    return {
        import_watch_path: current.import_watch_path ?? null,
        fingerprint_server_url: current.fingerprint_server_url ?? null,
        ...changes,
    };
}

/** What the PUT answers: which startup-only settings the save changed. */
export interface SaveResult {
    restart_required?: string[];
    restart_required_labels?: string[];
}

/** Save some settings. Build the body with `configBody`, never by hand. */
export async function saveConfig(body: ConfigUpdate): Promise<SaveResult> {
    const { data } = await updateConfigApiConfigPut({ body, throwOnError: true });
    return data as SaveResult;
}

/** The credentials: the server never returns them, only whether one is stored. */
export const SECRET_FIELDS = [
    'makemkv_key',
    'tmdb_api_key',
    'tvdb_api_key',
    'ai_api_key',
    'opensubtitles_api_key',
    'opensubtitles_password',
    'discdb_api_key',
    'discord_webhook_url',
    'jellyfin_api_key',
    'fanart_api_key',
] as const;
export type SecretField = (typeof SECRET_FIELDS)[number];

/** Whether a credential is stored, from the redacted config. */
export function secretIsSet(config: ConfigResponse, field: SecretField): boolean {
    if (field === 'discdb_api_key') return config.discdb_api_key_set;
    return Boolean(config[field]);
}

/** Forget the saved TheTVDB key (the only credential the server can forget). */
export async function removeTvdbKey(): Promise<{ tvdb_configured: boolean }> {
    const { data } = await removeTvdbApiKeyApiConfigTvdbApiKeyDelete({ throwOnError: true });
    return { tvdb_configured: Boolean((data as { tvdb_configured?: boolean } | undefined)?.tvdb_configured) };
}

// Checks. Most are allowed only on the host or with LAN access on; the server
// says so in its error, which the screen shows as is.
export const checkPath = async (path: string) =>
    (await validatePathApiValidatePathPost({ body: { path }, throwOnError: true })).data;
export const checkTmdb = async (apiKey: string) =>
    (await validateTmdbApiValidateTmdbPost({ body: { api_key: apiKey }, throwOnError: true })).data;
/** Blank fields mean "use the saved value", field by field. */
export const checkOpenSubtitles = async () =>
    (await validateOpensubtitlesApiValidateOpensubtitlesPost({ body: {}, throwOnError: true })).data;
/** No key: the server uses the saved one. */
export const checkAi = async (provider: string, model: string, baseUrl: string) =>
    (
        await validateAiApiValidateAiPost({
            body: { provider, model: model || null, base_url: baseUrl || null },
            throwOnError: true,
        })
    ).data;
/** Posts a sample to the saved webhook (the server tests only the saved one). */
export const testDiscord = async () =>
    (await testDiscordWebhookApiValidateDiscordWebhookPost({ throwOnError: true })).data;
/**
 * Asks Jellyfin for its name and version. Blank means the saved value; the
 * server sends the saved key only to the saved address, so a typed address
 * needs a typed key.
 */
export const checkJellyfin = async (url: string, apiKey: string) =>
    (
        await validateJellyfinApiValidateJellyfinPost({
            body: { url: url || null, api_key: apiKey || null },
            throwOnError: true,
        })
    ).data;
export const checkMakemkv = async (path: string) =>
    (await validateMakemkvApiValidateMakemkvPost({ body: { path }, throwOnError: true })).data;
export const checkFfmpeg = async (path: string) =>
    (await validateFfmpegApiValidateFfmpegPost({ body: { path }, throwOnError: true })).data;

/** MakeMKV and FFmpeg as the server finds them. Slow (it runs them), so kept a while. */
export const toolsQuery = () => ({ ...detectToolsApiDetectToolsGetOptions(), staleTime: 5 * 60_000, retry: false });

/** The models a local AI server offers. Never fails: an error comes back as `error`. */
export const localModelsQuery = (provider: string, baseUrl: string) => ({
    ...listLocalModelsApiAiLocalModelsGetOptions({ query: { provider, base_url: baseUrl } }),
    staleTime: 60_000,
    retry: false,
});

/** The speech-recognition device and the GPU download state. */
export interface AsrStatus {
    device?: string;
    gpu_state?: string;
    gpu_download_size_bytes?: number;
    gpu_download?: { state?: string; downloaded?: number; total?: number; error?: string | null };
}
export const asrStatusQuery = () => ({
    ...getAsrStatusApiAsrStatusGetOptions(),
    select: (data: unknown) => data as AsrStatus,
});
/**
 * Whether Engram can restart itself (`can_restart`: the packaged desktop build,
 * or in Kubernetes, where the pod starts the container again; plain Docker and
 * a source run cannot) and whether a disc is busy
 * (`active_jobs`: identifying, backing up, ripping, matching or adding to the
 * library), in which case the server refuses a restart.
 */
export interface RestartStatus {
    mode: 'packaged' | 'kubernetes' | 'docker' | 'source' | string;
    can_restart: boolean;
    hint: string;
    active_jobs: boolean;
}
export const restartStatusKey = () => ['v2', 'restart-status'] as const;
export const restartStatusQuery = () => ({
    queryKey: restartStatusKey(),
    queryFn: async () => (await restartStatusApiRestartStatusGet({ throwOnError: true })).data as unknown as RestartStatus,
    // A disc starting or finishing flips the button without a reload.
    refetchInterval: 5000,
    retry: false,
    meta: { localCopy: false },
});

/**
 * Ask the server to restart itself. The custom header is required: it makes a
 * cross-site request need a preflight, so another web page can't fire this.
 */
export async function restartEngram(): Promise<void> {
    await restartBackendApiRestartPost({ headers: { 'X-Engram-Request': '1' }, throwOnError: true });
}

/**
 * After asking for a restart: wait until the server has gone away and answers
 * again. `check` resolves true when the server answers. Gives up after `tries`.
 */
export async function waitForRestart(
    check: () => Promise<boolean>,
    { tries = 60, delayMs = 1000 }: { tries?: number; delayMs?: number } = {},
): Promise<boolean> {
    let sawDown = false;
    for (let i = 0; i < tries; i++) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        const up = await check().catch(() => false);
        if (!up) sawDown = true;
        else if (sawDown) return true;
    }
    return false;
}

/**
 * Whether Engram itself answers. A 5xx is the gateway saying it is down; a 4xx
 * (a refusal) still comes from a running Engram.
 */
export async function serverAnswers(): Promise<boolean> {
    const { response } = await restartStatusApiRestartStatusGet();
    return response !== undefined && response.status < 500;
}

export const enableGpu = async () => (await enableGpuAccelerationApiAsrGpuEnablePost({ throwOnError: true })).data;
export const disableGpu = async () => (await disableGpuAccelerationApiAsrGpuDisablePost({ throwOnError: true })).data;
