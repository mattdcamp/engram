/**
 * Buttons that ask the server to check something: a folder, a token, a
 * connection. Many of these checks are allowed only on the Engram computer or
 * with LAN access on; the server's refusal is shown as it gives it.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { checkFanart } from '../api/art';
import { errorText } from '../api/queries';
import {
    asrStatusQuery,
    checkAi,
    checkFfmpeg,
    checkJellyfin,
    checkMakemkv,
    checkOpenSubtitles,
    checkPath,
    checkTmdb,
    disableGpu,
    enableGpu,
    testDiscord,
    toolsQuery,
    type PathCheckResponse,
    type ToolDetectionResult,
    type ValidationResponse,
} from '../api/settings';
import { CheckResult, buttonClass } from './fields';

type Outcome = { tone: 'good' | 'warn' | 'bad'; text: ReactNode };

function CheckButton<R>({
    label,
    busyLabel = 'Checking…',
    run,
    describe,
    disabled,
}: {
    label: string;
    busyLabel?: string;
    run: () => Promise<R>;
    describe: (result: R) => Outcome;
    disabled?: boolean;
}) {
    const check = useMutation({ mutationFn: run });
    const outcome: Outcome | null = check.isSuccess
        ? describe(check.data)
        : check.isError
          ? { tone: 'bad', text: errorText(check.error) }
          : null;
    return (
        <>
            <button
                type="button"
                className={buttonClass}
                disabled={disabled || check.isPending}
                onClick={() => check.mutate()}
            >
                {check.isPending ? busyLabel : label}
            </button>
            {outcome && (
                <div className="basis-full">
                    <CheckResult tone={outcome.tone}>{outcome.text}</CheckResult>
                </div>
            )}
        </>
    );
}

/** valid / rejected / could not check, from a ValidationResponse. */
function validation(goodText: string) {
    return (result: ValidationResponse): Outcome =>
        result.valid
            ? { tone: 'good', text: result.version ? `${goodText} (${result.version})` : goodText }
            : { tone: 'bad', text: result.error || 'That did not work.' };
}

function bytes(n: number): string {
    if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`;
    if (n >= 1e9) return `${Math.round(n / 1e9)} GB`;
    return `${Math.round(n / 1e6)} MB`;
}

function describePath(result: PathCheckResponse, typed: string): Outcome {
    const savedAs = result.normalized && result.normalized !== typed ? ` Saved as ${result.normalized}.` : '';
    if (result.unreachable) {
        return { tone: 'warn', text: `Not reachable right now (an offline share?). It can still be saved.${savedAs}` };
    }
    if (!result.ok) return { tone: 'bad', text: result.reason || 'Engram cannot write here.' };
    if (result.will_create) return { tone: 'good', text: `Does not exist yet; Engram will create it.${savedAs}` };
    const parts = ['Writable'];
    if (result.is_network) parts.push('network share');
    if (result.free_bytes != null) parts.push(`${bytes(result.free_bytes)} free`);
    return { tone: 'good', text: `${parts.join(' · ')}.${savedAs}` };
}

export function PathCheck({ path }: { path: string }) {
    return (
        <CheckButton
            label="Check"
            disabled={!path.trim()}
            run={() => checkPath(path)}
            describe={(result) => describePath(result, path)}
        />
    );
}

export function TmdbCheck({ typed }: { typed: string }) {
    return (
        <CheckButton
            label="Test token"
            disabled={!typed}
            run={() => checkTmdb(typed)}
            describe={validation('Token works')}
        />
    );
}

/** Typed key, or (blank) the saved one. */
export function FanartCheck({ typed }: { typed: string }) {
    return <CheckButton label="Test key" run={() => checkFanart(typed)} describe={validation('Key works')} />;
}

export function OpenSubtitlesCheck() {
    return (
        <CheckButton
            label="Test login"
            run={checkOpenSubtitles}
            describe={validation('Signed in')}
        />
    );
}

export function AiCheck({ provider, model, baseUrl }: { provider: string; model: string; baseUrl: string }) {
    return (
        <CheckButton
            label="Test connection"
            busyLabel="Testing…"
            run={() => checkAi(provider, model, baseUrl)}
            describe={validation('Connected')}
        />
    );
}

/** Tests the saved address with the typed key, or the saved key when none is typed. */
export function JellyfinCheck({ typed }: { typed: string }) {
    return (
        <CheckButton
            label="Test"
            busyLabel="Testing…"
            run={() => checkJellyfin('', typed)}
            describe={validation('Connected')}
        />
    );
}

export function DiscordCheck() {
    return (
        <CheckButton
            label="Send test message"
            busyLabel="Sending…"
            run={testDiscord}
            describe={validation('Sent. Check the channel.')}
        />
    );
}

export function ToolPathCheck({ tool, path }: { tool: 'makemkv' | 'ffmpeg'; path: string }) {
    return (
        <CheckButton
            label="Check"
            disabled={tool === 'makemkv' && !path.trim()}
            run={() => (tool === 'makemkv' ? checkMakemkv(path) : checkFfmpeg(path))}
            describe={validation(tool === 'makemkv' ? 'MakeMKV works' : 'FFmpeg works')}
        />
    );
}

function ToolCard({ name, result }: { name: string; result: ToolDetectionResult | undefined }) {
    return (
        <li className="min-w-0 rounded-md bg-raised px-3 py-2">
            <p className="text-sm font-medium">
                {name}{' '}
                <span className={result?.found ? 'text-good' : 'text-warn'}>
                    {result ? (result.found ? 'found' : 'not found') : '…'}
                </span>
            </p>
            {result?.found && (
                <p className="break-all text-xs text-muted">
                    {[result.version, result.path].filter(Boolean).join(' · ')}
                </p>
            )}
            {result && !result.found && result.error && <p className="text-xs text-muted">{result.error}</p>}
        </li>
    );
}

/** What the server finds of MakeMKV and FFmpeg, with a re-scan. */
export function ToolsStatus() {
    const tools = useQuery(toolsQuery());
    return (
        <div className="flex flex-col gap-2 px-3 py-3">
            <div className="flex items-center gap-2">
                <p className="flex-1 text-sm font-medium">Programs Engram uses</p>
                <button
                    type="button"
                    className={buttonClass}
                    disabled={tools.isFetching}
                    onClick={() => void tools.refetch()}
                >
                    {tools.isFetching ? 'Scanning…' : 'Re-scan'}
                </button>
            </div>
            {tools.isError ? (
                <CheckResult tone="bad">{errorText(tools.error)}</CheckResult>
            ) : (
                <ul className="grid gap-2 sm:grid-cols-2">
                    <ToolCard name="MakeMKV" result={tools.data?.makemkv} />
                    <ToolCard name="FFmpeg" result={tools.data?.ffmpeg} />
                </ul>
            )}
        </div>
    );
}

const GPU_TEXT: Record<string, string> = {
    active: 'On: transcription runs on the GPU.',
    restart_pending: 'Ready. Takes effect after Engram restarts.',
    enabled_not_active:
        'On, but the GPU libraries did not load, so transcription runs on the CPU. Updating the NVIDIA driver often fixes this.',
    available_not_installed: 'An NVIDIA GPU is available. Turning this on downloads the CUDA libraries first.',
    available_not_enabled: 'An NVIDIA GPU is available and the CUDA libraries are downloaded.',
    unavailable: 'No NVIDIA GPU found on the Engram computer, so transcription runs on the CPU.',
    unsupported_os: 'Needs an NVIDIA GPU on Windows or Linux; not available on this system.',
    error: 'The download failed.',
};

/** GPU transcription: state, download progress, on/off. Applies on the next restart. */
export function GpuPanel() {
    const queryClient = useQueryClient();
    const status = useQuery({
        ...asrStatusQuery(),
        refetchInterval: (query) => {
            const state = (query.state.data as { gpu_state?: string } | undefined)?.gpu_state;
            return state === 'downloading' || state === 'installing' ? 1500 : false;
        },
    });
    const refresh = () => queryClient.invalidateQueries({ queryKey: asrStatusQuery().queryKey });
    const enable = useMutation({ mutationFn: enableGpu, onSettled: refresh });
    const disable = useMutation({ mutationFn: disableGpu, onSettled: refresh });

    const state = status.data?.gpu_state ?? '';
    const download = status.data?.gpu_download;
    const percent = download?.total ? Math.round(((download.downloaded ?? 0) / download.total) * 100) : 0;
    const size = status.data?.gpu_download_size_bytes;
    const canEnable = ['available_not_installed', 'available_not_enabled', 'error'].includes(state);
    const canDisable = ['active', 'restart_pending', 'enabled_not_active'].includes(state);
    const failure = enable.error ?? disable.error;

    return (
        <div className="flex flex-col gap-2 px-3 py-3" data-setting="enable_gpu_acceleration">
            <p className="text-sm font-medium">GPU acceleration</p>
            <p className="text-sm text-muted text-pretty">
                {status.isPending
                    ? 'Checking…'
                    : status.isError
                      ? errorText(status.error)
                      : state === 'downloading' || state === 'installing'
                        ? state === 'installing'
                            ? 'Installing the CUDA libraries…'
                            : `Downloading the CUDA libraries… ${percent}%`
                        : (GPU_TEXT[state] ?? state)}
            </p>
            {state === 'downloading' && (
                <div className="h-1 overflow-hidden rounded-full bg-raised" aria-hidden>
                    <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${percent}%` }} />
                </div>
            )}
            {download?.state === 'error' && download.error && <CheckResult tone="bad">{download.error}</CheckResult>}
            <div className="flex flex-wrap gap-2">
                {canEnable && (
                    <button type="button" className={buttonClass} disabled={enable.isPending} onClick={() => enable.mutate()}>
                        {state === 'available_not_enabled'
                            ? 'Turn on'
                            : `Download and turn on${size ? ` (~${bytes(size)})` : ''}`}
                    </button>
                )}
                {canDisable && (
                    <button type="button" className={buttonClass} disabled={disable.isPending} onClick={() => disable.mutate()}>
                        Turn off
                    </button>
                )}
            </div>
            {canEnable && state !== 'available_not_enabled' && (
                <p className="text-xs text-faint">
                    Downloading accepts the{' '}
                    <a
                        className="underline hover:text-ink"
                        href="https://docs.nvidia.com/cuda/eula/index.html"
                        target="_blank"
                        rel="noreferrer"
                    >
                        NVIDIA CUDA licence
                    </a>
                    .
                </p>
            )}
            {failure && <CheckResult tone="bad">{errorText(failure)}</CheckResult>}
            {(enable.isSuccess || disable.isSuccess) && (
                <CheckResult tone="warn">Takes effect after Engram restarts.</CheckResult>
            )}
        </div>
    );
}
