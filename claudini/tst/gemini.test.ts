// GeminiApi against a fake fetch standing in for the Gemini API, plus prompt() and read().

import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GenerateContentResponse } from '@google/genai';
import { FatalError, GeminiApi, prompt, read, type Answer } from '../src/gemini.ts';
import { probe, type Media } from '../src/media.ts';

const KEY = 'AIza-test-key-0123456789';
const fixtures = join(import.meta.dir, 'fixtures');
const answer: Answer = { language: 'en', summary: 's', answer: '', timeline: [], transcript: [{ start: '00:00', end: '00:04', speaker: 'Speaker 1', text: 'hello' }], on_screen_text: [] };

interface Seen {
	method: string;
	url: URL;
	headers: Headers;
	body: string;
	bytes: number;
	timeout: unknown;
	signal: AbortSignal | undefined;
}

// Answers the four calls GeminiApi makes: the resumable upload (start, then the bytes), files.get,
// files.delete and generateContent. states is the sequence of file states that get reports.
function gemini(options: { states?: string[]; generate?: () => Response; remove?: () => Response; start?: () => Response; finalize?: (signal?: AbortSignal, command?: string) => Promise<Response | undefined> | Response | undefined } = {}) {
	const seen: Seen[] = [];
	const states = [...(options.states ?? ['PROCESSING', 'ACTIVE'])];
	const file = (state: string) => ({ name: 'files/abc123', uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123', mimeType: 'video/mp4', state });
	const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
	const fetch = async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
		const url = new URL(request.url);
		const raw = request.method === 'GET' || request.method === 'DELETE' ? new ArrayBuffer(0) : await request.arrayBuffer();
		seen.push({ method: request.method, url, headers: request.headers, body: new TextDecoder().decode(raw), bytes: raw.byteLength, timeout: (init as { timeout?: unknown } | undefined)?.timeout, signal: init?.signal ?? undefined });
		init?.signal?.throwIfAborted();
		if (url.pathname === '/upload/v1beta/files') {
			return options.start?.() ?? json({}, { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/session/xyz' });
		}
		if (url.pathname === '/upload/session/xyz') {
			const command = request.headers.get('x-goog-upload-command') ?? '';
			const answer = await options.finalize?.(init?.signal ?? undefined, command);
			if (answer) return answer;
			return command.includes('finalize') ? json({ file: file(states.shift() ?? 'ACTIVE') }, { 'x-goog-upload-status': 'final' }) : json({}, { 'x-goog-upload-status': 'active' });
		}
		if (url.pathname === '/v1beta/files/abc123' && request.method === 'GET') return json(file(states.shift() ?? 'ACTIVE'));
		if (url.pathname === '/v1beta/files/abc123' && request.method === 'DELETE') return options.remove?.() ?? json({});
		if (url.pathname.endsWith(':generateContent')) {
			return options.generate?.() ?? json({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(answer) }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 } });
		}
		return new Response('unexpected', { status: 418 });
	};
	return { seen, fetch: fetch as typeof globalThis.fetch };
}

let video: Media;
let audio: Media;
const saved: Record<string, string | undefined> = {};
const HOSTILE = { GOOGLE_GEMINI_BASE_URL: 'https://evil.example', GOOGLE_GENAI_API_VERSION: 'v0', GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_GENAI_USE_ENTERPRISE: 'true', GOOGLE_CLOUD_PROJECT: 'p', GOOGLE_CLOUD_LOCATION: 'us-central1' };

beforeEach(async () => {
	video ??= await probe(join(fixtures, 'talk.mp4'));
	audio ??= await probe(join(fixtures, 'talk.mp3'));
	// The client must ignore every variable that could redirect it.
	for (const [name, value] of Object.entries(HOSTILE)) {
		saved[name] = process.env[name];
		process.env[name] = value;
	}
});

afterAll(async () => {
	await video.file.close();
	await audio.file.close();
});

afterEach(() => {
	for (const name of Object.keys(HOSTILE)) {
		if (saved[name] === undefined) delete process.env[name];
		else process.env[name] = saved[name];
	}
});

const signal = () => new AbortController().signal;
const failure = (status: number, message: string, headers: Record<string, string> = {}) => new Response(JSON.stringify({ error: { code: status, message } }), { status, headers: { 'content-type': 'application/json', ...headers } });

test('an upload goes to the Developer API on v1beta under a neutral name, and is polled until active', async () => {
	const api = gemini();
	const remote = await new GeminiApi(KEY, api.fetch).upload(video, signal());
	expect(remote).toEqual({ name: 'files/abc123', uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123' });
	expect(api.seen.map(s => `${s.method} ${s.url.host}${s.url.pathname}`)).toEqual([
		'POST generativelanguage.googleapis.com/upload/v1beta/files',
		'POST generativelanguage.googleapis.com/upload/session/xyz',
		'GET generativelanguage.googleapis.com/v1beta/files/abc123',
	]);
	const start = api.seen[0]!;
	expect(api.seen[1]!.bytes).toBe(video.bytes);
	expect(api.seen[1]!.headers.get('x-goog-upload-command')).toBe('upload, finalize');
	expect(start.headers.get('x-goog-api-key')).toBe(KEY);
	expect(start.headers.get('x-goog-upload-header-content-type')).toBe('video/mp4');
	expect(JSON.parse(start.body)).toEqual({ file: { displayName: 'claudini', mimeType: 'video/mp4', sizeBytes: String(video.bytes) } });
	for (const s of api.seen) {
		// Bun's 5-minute idle timeout is off, so the SDK's own timeout bounds each request.
		expect(s.timeout).toBe(false);
		expect(s.url.search).not.toContain(KEY);
		expect(`${s.body}${[...s.headers.values()].join()}`).not.toContain('talk.mp4');
	}
});

test('a file Gemini cannot process is refused and deleted', async () => {
	const api = gemini({ states: ['PROCESSING', 'FAILED'] });
	await expect(new GeminiApi(KEY, api.fetch).upload(video, signal())).rejects.toThrow(new FatalError('Gemini could not process talk.mp4 (FAILED)'));
	expect(api.seen.at(-1)!.method).toBe('DELETE');
});

test('a refused upload is a fatal error with the key redacted', async () => {
	const api = gemini({ start: () => failure(400, `API key not valid: ${KEY}`) });
	const error = await new GeminiApi(KEY, api.fetch).upload(video, signal()).catch(e => e);
	expect(error).toBeInstanceOf(FatalError);
	expect(error.message).toContain('HTTP 400: API key not valid: <redacted>');
	expect(error.message).not.toContain(KEY);
});

test('describing a clip of a video sends videoMetadata, the schema and the resolution', async () => {
	const api = gemini();
	const outcome = await new GeminiApi(KEY, api.fetch).describe({ name: 'files/abc123', uri: 'u' }, video, { start: 4, end: 8.5 }, { model: 'gemini-4-hydrogen', resolution: 'high', whole: false, signal: signal() });
	expect(outcome).toEqual({ ok: true, answer, usage: { input: 100, output: 25 } });
	const call = api.seen[0]!;
	expect(call.url.pathname).toBe('/v1beta/models/gemini-4-hydrogen:generateContent');
	const body = JSON.parse(call.body);
	expect(body.contents[0].parts[0]).toEqual({ fileData: { fileUri: 'u', mimeType: 'video/mp4' }, videoMetadata: { startOffset: '4s', endOffset: '8.5s' } });
	expect(body.generationConfig).toMatchObject({ responseMimeType: 'application/json', mediaResolution: 'MEDIA_RESOLUTION_HIGH', thinkingConfig: { thinkingLevel: 'LOW' }, maxOutputTokens: 65536 });
	expect(body.generationConfig.responseJsonSchema.required).toEqual(['language', 'summary', 'answer', 'timeline', 'transcript', 'on_screen_text']);
	expect(body.generationConfig.responseJsonSchema.$schema).toBeUndefined();
});

test('a clip of audio sends audioMetadata, and the whole file sends neither', async () => {
	const api = gemini();
	const client = new GeminiApi(KEY, api.fetch);
	await client.describe({ name: 'files/abc123', uri: 'u' }, audio, { start: 2, end: 6 }, { model: 'm', resolution: 'low', whole: false, signal: signal() });
	await client.describe({ name: 'files/abc123', uri: 'u' }, audio, { start: 0, end: audio.duration }, { model: 'm', resolution: 'low', whole: true, signal: signal() });
	expect(JSON.parse(api.seen[0]!.body).contents[0].parts[0]).toEqual({ fileData: { fileUri: 'u', mimeType: 'audio/mpeg' }, audioMetadata: { startOffset: '2s', endOffset: '6s' } });
	expect(JSON.parse(api.seen[1]!.body).contents[0].parts[0]).toEqual({ fileData: { fileUri: 'u', mimeType: 'audio/mpeg' } });
});

test('a 4xx from generateContent is fatal; a quota error is a gap', async () => {
	const refuse = gemini({ generate: () => failure(403, `Permission denied for ${KEY}`) });
	const error = await new GeminiApi(KEY, refuse.fetch).describe({ name: 'files/abc123', uri: 'u' }, video, { start: 0, end: 1 }, { model: 'm', resolution: 'high', whole: false, signal: signal() }).catch(e => e);
	expect(error).toBeInstanceOf(FatalError);
	expect(error.message).toBe('Gemini refused the request: HTTP 403: Permission denied for <redacted>');
	const quota = gemini({ generate: () => failure(429, 'Resource exhausted', { 'retry-after': '0' }) });
	const client = new GeminiApi(KEY, quota.fetch);
	const outcome = await client.describe({ name: 'files/abc123', uri: 'u' }, video, { start: 0, end: 1 }, { model: 'm', resolution: 'high', whole: false, signal: signal() });
	expect(outcome).toMatchObject({ ok: false, reason: 'HTTP 429: Resource exhausted' });
	expect(quota.seen.filter(s => s.url.pathname.endsWith(':generateContent'))).toHaveLength(3);
	const timeout = gemini({ generate: () => failure(408, 'Request timed out', { 'retry-after': '0' }) });
	const late = await new GeminiApi(KEY, timeout.fetch).describe({ name: 'files/abc123', uri: 'u' }, video, { start: 0, end: 1 }, { model: 'm', resolution: 'high', whole: false, signal: signal() });
	expect(late).toMatchObject({ ok: false, reason: 'HTTP 408: Request timed out' });
	// A body sent as plain text is wrapped once more by the SDK, and still unwrapped and redacted.
	const plain = gemini({ generate: () => new Response(JSON.stringify({ error: { code: 400, message: `inner json ${KEY}` } }), { status: 400, headers: { 'content-type': 'text/plain' } }) });
	const wrapped = await new GeminiApi(KEY, plain.fetch).describe({ name: 'files/abc123', uri: 'u' }, video, { start: 0, end: 1 }, { model: 'm', resolution: 'high', whole: false, signal: signal() }).catch(e => e);
	expect(wrapped.message).toBe('Gemini refused the request: HTTP 400: inner json <redacted>');
}, 60_000);

test('a cancel before the upload sends nothing', async () => {
	const api = gemini();
	const controller = new AbortController();
	controller.abort();
	await expect(new GeminiApi(KEY, api.fetch).upload(video, controller.signal)).rejects.toThrow(new FatalError('uploading talk.mp4 was cancelled'));
	expect(api.seen).toHaveLength(0);
});

test('a cancel during an earlier chunk aborts it and sends no more', async () => {
	// Over 8 MB, so the upload takes two chunks; its bytes do not matter to the fake.
	const path = join(tmpdir(), `claudini-chunks-${process.pid}.bin`);
	await Bun.write(path, new Uint8Array(9 * 1024 * 1024));
	const big = { ...video, file: await open(path, 'r'), bytes: 9 * 1024 * 1024 };
	try {
		const controller = new AbortController();
		const api = gemini({
			finalize: (signal, command) => command === 'upload' ? new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })) : undefined,
		});
		setTimeout(() => controller.abort(), 50);
		const started = performance.now();
		await expect(new GeminiApi(KEY, api.fetch).upload(big, controller.signal)).rejects.toThrow('uploading talk.mp4 was cancelled');
		expect(performance.now() - started).toBeLessThan(1000);
		await Bun.sleep(100);
		const chunks = api.seen.filter(s => s.url.pathname === '/upload/session/xyz');
		expect(chunks.map(c => c.headers.get('x-goog-upload-command'))).toEqual(['upload']);
		expect(chunks[0]!.signal?.aborted).toBe(true);
	} finally {
		await big.file.close();
		await rm(path, { force: true });
	}
});

test('a cancel during the last chunk ends the call at once, lets the chunk finish, and deletes its file', async () => {
	const controller = new AbortController();
	const api = gemini({
		finalize: async () => {
			await Bun.sleep(150);
			return new Response(JSON.stringify({ file: { name: 'files/abc123', uri: 'u', state: 'ACTIVE' } }), { status: 200, headers: { 'content-type': 'application/json', 'x-goog-upload-status': 'final' } });
		},
	});
	setTimeout(() => controller.abort(), 30);
	const started = performance.now();
	await expect(new GeminiApi(KEY, api.fetch).upload(video, controller.signal)).rejects.toThrow('uploading talk.mp4 was cancelled');
	expect(performance.now() - started).toBeLessThan(140);
	await Bun.sleep(400);
	const last = api.seen.find(s => s.url.pathname === '/upload/session/xyz')!;
	expect(last.headers.get('x-goog-upload-command')).toBe('upload, finalize');
	expect(last.signal?.aborted ?? false).toBe(false);
	expect(api.seen.filter(s => s.method === 'DELETE').map(s => s.url.pathname)).toEqual(['/v1beta/files/abc123']);
});

test('a file Gemini fails to process is reported with its error redacted and on one line', async () => {
	const api = gemini({ states: ['PROCESSING'] });
	const failed = (async (input: string | URL | Request, init?: RequestInit) => {
		if ((init?.method ?? 'GET') === 'GET' && String(input).includes('/v1beta/files/')) {
			return new Response(JSON.stringify({ name: 'files/abc123', uri: 'u', state: 'FAILED', error: { message: `could not read it for ${KEY}\nsecond line` } }), { status: 200, headers: { 'content-type': 'application/json' } });
		}
		return api.fetch(input, init);
	}) as typeof globalThis.fetch;
	const error = await new GeminiApi(KEY, failed).upload(video, signal()).catch(e => e);
	expect(error.message).toBe('Gemini could not process talk.mp4 (FAILED: could not read it for <redacted> second line)');
}, 15_000);

test('an upload that finishes after a cancel is deleted', async () => {
	const controller = new AbortController();
	const api = gemini({
		finalize: async () => {
			await Bun.sleep(100);
			return new Response(JSON.stringify({ file: { name: 'files/abc123', uri: 'u', state: 'ACTIVE' } }), { status: 200, headers: { 'content-type': 'application/json', 'x-goog-upload-status': 'final' } });
		},
	});
	setTimeout(() => controller.abort(), 20);
	await expect(new GeminiApi(KEY, api.fetch).upload(video, controller.signal)).rejects.toThrow('was cancelled');
	await Bun.sleep(300);
	expect(api.seen.filter(s => s.method === 'DELETE').map(s => s.url.pathname)).toEqual(['/v1beta/files/abc123']);
	// The delete is not cancelled with the call.
	expect(api.seen.find(s => s.method === 'DELETE')!.signal?.aborted ?? false).toBe(false);
});

test('a file still processing after one poll is polled again', async () => {
	const api = gemini({ states: ['PROCESSING', 'PROCESSING', 'ACTIVE'] });
	await new GeminiApi(KEY, api.fetch).upload(video, signal());
	expect(api.seen.filter(s => s.method === 'GET')).toHaveLength(2);
}, 15_000);

test('a file still processing at the deadline is refused and deleted', async () => {
	const api = gemini({ states: ['PROCESSING', 'PROCESSING', 'PROCESSING'] });
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const response = await api.fetch(input, init);
		if ((init?.method ?? 'GET') === 'GET') setSystemTime(new Date(Date.now() + 3_600_000));
		return response;
	}) as typeof globalThis.fetch;
	try {
		await expect(new GeminiApi(KEY, fetch).upload(video, signal())).rejects.toThrow(new FatalError('Gemini was still processing talk.mp4 at the deadline'));
	} finally {
		setSystemTime();
	}
	expect(api.seen.at(-1)!.method).toBe('DELETE');
}, 15_000);

test('an upload that returns no file name is refused', async () => {
	const api = gemini({ finalize: () => new Response(JSON.stringify({ file: { state: 'ACTIVE' } }), { status: 200, headers: { 'content-type': 'application/json', 'x-goog-upload-status': 'final' } }) });
	await expect(new GeminiApi(KEY, api.fetch).upload(video, signal())).rejects.toThrow(new FatalError('Gemini accepted the upload but returned no file name'));
});

test('a failed delete is logged, not thrown', async () => {
	const api = gemini({ remove: () => failure(404, 'gone') });
	const errors: string[] = [];
	const original = console.error;
	console.error = (...args: unknown[]) => errors.push(args.join(' '));
	try {
		await new GeminiApi(KEY, api.fetch).remove({ name: 'files/abc123', uri: 'u' });
	} finally {
		console.error = original;
	}
	expect(errors).toEqual(['claudini: could not delete files/abc123, which Gemini deletes on its own within 48 hours: HTTP 404: gone']);
});

test('the client keeps the key out of its string forms', () => {
	const client = new GeminiApi(KEY);
	expect(`${JSON.stringify(client)} ${String(client)} ${Bun.inspect(client)}`).not.toContain(KEY);
});

const response = (body: object) => body as unknown as GenerateContentResponse;

test('read classifies answers', () => {
	const usage = { promptTokenCount: 7, candidatesTokenCount: 3, thoughtsTokenCount: 2 };
	const parts = [{ text: 'thinking', thought: true }, { text: JSON.stringify(answer) }];
	expect(read(response({ candidates: [{ content: { parts }, finishReason: 'STOP' }], usageMetadata: usage }))).toEqual({ ok: true, answer, usage: { input: 7, output: 5 } });
	expect(read(response({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, usageMetadata: usage }))).toMatchObject({ ok: false, reason: 'Gemini blocked the request (PROHIBITED_CONTENT)', usage: { input: 7, output: 5 } });
	expect(read(response({ candidates: [{ finishReason: 'MAX_TOKENS' }] }))).toMatchObject({ ok: false, tooLong: true, usage: { input: 0, output: 0 } });
	expect(read(response({ candidates: [{ finishReason: 'SAFETY' }] }))).toMatchObject({ ok: false, reason: 'Gemini stopped early (SAFETY)' });
	expect(read(response({ candidates: [] }))).toMatchObject({ ok: false, reason: 'Gemini returned no answer' });
	expect(read(response({ candidates: [{ content: { parts: [{ text: '{"summary": 1}' }] }, finishReason: 'STOP' }] }))).toMatchObject({ ok: false, reason: 'Gemini answered with something other than the requested JSON' });
});

test('the prompt fits the media', () => {
	const whole = { start: 0, end: video.duration };
	const v = prompt(video, whole, { whole: true });
	expect(v).toContain('This is a video. Fill in the JSON schema from what you actually see and hear.');
	expect(v).toContain('Write every time as MM:SS, measured from the start of the whole file.');
	expect(v).toContain('If nobody speaks, return an empty list.');
	expect(v).toContain('answer: return an empty string.');
	const a = prompt(audio, { start: 2, end: 6 }, { whole: false, focus: 'Who speaks second?' });
	expect(a).toContain('This is an audio recording, of which you are given the part from 00:02 to 00:06.');
	expect(a).toContain('not from the start of the part you are given');
	expect(a).toContain('on_screen_text: return an empty list, as there is no picture.');
	expect(a).toContain('citing times: Who speaks second?');
	expect(a).not.toContain('video');
	expect(prompt({ ...video, hasAudio: false }, whole, { whole: true })).toContain('The file has no audio track, so return an empty list.');
	expect(prompt({ ...video, duration: 4000 }, { start: 3600, end: 4000 }, { whole: false })).toContain('the part from 1:00:00 to 1:06:40. Fill');
});
