import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, deliverLLMMatchResult, runLLMMatch } from './client';

const POST_URL = '/api/jobs/1/titles/7/llm-match?force=true&background=true';
const STATUS_URL = '/api/jobs/1/titles/7/llm-match';
const SUGGESTION = { episode: 3, confidence: 0.9, reasoning: 'Cargo.', runner_up: null, model: 'm' };

const reply = (status: number, body: unknown) =>
    ({
        ok: status >= 200 && status < 300,
        status,
        statusText: '',
        json: async () => body,
        text: async () => JSON.stringify(body),
    }) as Response;

let status: { running: boolean; status_code: number | null; result: unknown };
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === POST_URL && init?.method === 'POST') return reply(202, { status: 'running' });
    if (url === STATUS_URL) return reply(200, status);
    throw new Error(`unexpected ${url}`);
});

beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockClear();
    status = { running: true, status_code: null, result: null };
    vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('runLLMMatch in the background', () => {
    it('asks for background mode and resolves with the outcome pushed over the WebSocket', async () => {
        const run = runLLMMatch(1, 7, { force: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledWith(POST_URL, { method: 'POST' });

        // Another title's outcome is not this one's.
        deliverLLMMatchResult({ type: 'llm_match_result', job_id: 1, title_id: 8, status_code: 200, result: {} });
        deliverLLMMatchResult({
            type: 'llm_match_result', job_id: 1, title_id: 7, status_code: 200,
            result: { suggestion: SUGGESTION, reason: null },
        });

        await expect(run).resolves.toEqual({ suggestion: SUGGESTION, reason: null });
    });

    it('throws ApiError with the body for a failure, as a held request did', async () => {
        const run = runLLMMatch(1, 7, { force: true });
        const settled = run.catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(0);
        const body = { suggestion: null, reason: 'llm_error', detail: 'timeout', message: 'The AI timed out.' };
        deliverLLMMatchResult({ type: 'llm_match_result', job_id: 1, title_id: 7, status_code: 503, result: body });

        const error = await settled;
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(503);
        expect(JSON.parse((error as ApiError).body)).toEqual(body);
    });

    it('reads the outcome by polling when the WebSocket message was missed', async () => {
        const run = runLLMMatch(1, 7, { force: true });
        await vi.advanceTimersByTimeAsync(3000);
        expect(fetchMock).toHaveBeenCalledWith(STATUS_URL, undefined);

        status = { running: false, status_code: 200, result: { suggestion: null, reason: 'no_match' } };
        await vi.advanceTimersByTimeAsync(3000);

        await expect(run).resolves.toEqual({ suggestion: null, reason: 'no_match' });
        const polls = fetchMock.mock.calls.length;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fetchMock.mock.calls.length).toBe(polls);
    });

    it('gives up with an internal error when the server lost the run', async () => {
        status = { running: false, status_code: null, result: null };
        const run = runLLMMatch(1, 7, { force: true });
        const settled = run.catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(6000);

        const error = await settled;
        expect((error as ApiError).status).toBe(500);
        expect(JSON.parse((error as ApiError).body).reason).toBe('internal_error');
    });
});
