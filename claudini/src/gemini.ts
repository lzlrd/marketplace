// Everything that talks to Gemini sits behind the small Gemini interface: upload a file, describe
// one window of it, remove it. Only GeminiApi touches @google/genai, so the tests swap in a fake.

// The client pins the Developer API, Google's base URL and the API version, so no
// GOOGLE_GENAI_* or GOOGLE_GEMINI_BASE_URL variable in the environment can send the key, or the
// file, anywhere else. v1beta because audio clipping (audioMetadata) is refused on v1. The key
// travels in the x-goog-api-key header and is redacted from every message that leaves here.

import { ApiError, FileState, GoogleGenAI, MediaResolution, ThinkingLevel, type GenerateContentResponse, type Part } from '@google/genai';
import { z } from 'zod';
import { FileBlob, type Media } from './media.ts';
import { formatTime } from './time.ts';

export type Resolution = 'low' | 'medium' | 'high';

// Seconds from the start of the file.
export interface Window {
	start: number;
	end: number;
}

const Span = { start: z.string().describe('Start time'), end: z.string().describe('End time') };

export const Answer = z.object({
	language: z.string().describe('BCP 47 codes of the languages spoken, comma separated, or "none"'),
	summary: z.string(),
	answer: z.string(),
	timeline: z.array(z.object({ ...Span, description: z.string() })),
	transcript: z.array(z.object({ ...Span, speaker: z.string(), text: z.string().describe('Verbatim, in the language spoken') })),
	on_screen_text: z.array(z.object({ at: z.string().describe('Time the text first appears'), text: z.string().describe('Exactly as shown') })),
});
export type Answer = z.infer<typeof Answer>;

const { $schema: _, ...SCHEMA } = z.toJSONSchema(Answer) as Record<string, unknown>;

export interface Usage {
	input: number;
	output: number;
}

export type Outcome = { ok: true; answer: Answer; usage: Usage } | { ok: false; reason: string; usage: Usage; tooLong?: true };

export interface Remote {
	name: string;
	uri: string;
}

export interface DescribeOptions {
	model: string;
	resolution: Resolution;
	focus?: string;
	// True when the window is the whole file, so no clip is sent.
	whole: boolean;
	signal: AbortSignal;
}

export interface Gemini {
	upload(media: Media, signal: AbortSignal): Promise<Remote>;
	describe(remote: Remote, media: Media, window: Window, options: DescribeOptions): Promise<Outcome>;
	remove(remote: Remote): Promise<void>;
}

// No later request can succeed either: the key, the model or the file was refused.
export class FatalError extends Error {}

const BASE_URL = 'https://generativelanguage.googleapis.com';
const REQUEST_TIMEOUT_MS = 15 * 60_000;
// The model's own ceiling (gemini-4-hydrogen reports 65,536); Gemini clamps a larger value.
const MAX_OUTPUT_TOKENS = 65_536;
const POLL_MS = 2000;
const RESOLUTIONS: Record<Resolution, MediaResolution> = {
	low: MediaResolution.MEDIA_RESOLUTION_LOW,
	medium: MediaResolution.MEDIA_RESOLUTION_MEDIUM,
	high: MediaResolution.MEDIA_RESOLUTION_HIGH,
};
const NO_USAGE: Usage = { input: 0, output: 0 };

export function prompt(media: Media, window: Window, options: Pick<DescribeOptions, 'focus' | 'whole'>): string {
	const long = media.duration >= 3600;
	const video = media.kind === 'video';
	const part = options.whole ? '' : `, of which you are given the part from ${formatTime(window.start, long)} to ${formatTime(window.end, long)}`;
	return [
		`This is ${video ? 'a video' : 'an audio recording'}${part}. Fill in the JSON schema from what you actually ${video ? 'see and hear' : 'hear'}. Never invent speech, text or events.`,
		`Write every time as ${long ? 'H:MM:SS' : 'MM:SS'}, measured from the start of the whole file${options.whole ? '' : ', not from the start of the part you are given'}.`,
		`transcript: every word spoken, verbatim and in the language actually spoken (do not translate), in segments of a sentence or two, each with a start and end time and a speaker label. Label speakers Speaker 1, Speaker 2 and so on, consistently; use a person's name instead only when it is said or shown. ${media.hasAudio ? 'If nobody speaks, return an empty list.' : 'The file has no audio track, so return an empty list.'}`,
		video
			? 'on_screen_text: every distinct piece of text visible on screen (titles, slides, captions, signs, user interfaces, code, documents), copied exactly as shown, with the time it first appears. List text again only when it changes.'
			: 'on_screen_text: return an empty list, as there is no picture.',
		video
			? 'timeline: what happens, in order, one entry per scene or notable change, each with a start and end time and a description of what is shown and done.'
			: 'timeline: how the recording unfolds, in order, one entry per section (topics, music, notable sounds), each with a start and end time and a description.',
		`summary: a few sentences on what this ${video ? 'video' : 'recording'} is and what happens in it.`,
		options.focus ? `answer: answer this request about the ${video ? 'video' : 'recording'} as fully as its content allows, citing times: ${options.focus}` : 'answer: return an empty string.',
		'language: the BCP 47 codes of the languages spoken, comma separated, or "none" if nobody speaks.',
	].join('\n\n');
}

// Classifies an answered request. Usage is kept whatever the outcome, since it was billed.
export function read(response: GenerateContentResponse): Outcome {
	const meta = response.usageMetadata;
	const usage = { input: meta?.promptTokenCount ?? 0, output: (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0) };
	const blocked = response.promptFeedback?.blockReason;
	if (blocked) return { ok: false, reason: `Gemini blocked the request (${blocked})`, usage };
	const candidate = response.candidates?.[0];
	if (!candidate) return { ok: false, reason: 'Gemini returned no answer', usage };
	const finish = candidate.finishReason;
	if (finish === 'MAX_TOKENS') return { ok: false, reason: 'the answer reached the output limit', usage, tooLong: true };
	if (finish && finish !== 'STOP') return { ok: false, reason: `Gemini stopped early (${finish})`, usage };
	const text = candidate.content?.parts?.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('') ?? '';
	try {
		return { ok: true, answer: Answer.parse(JSON.parse(text)), usage };
	} catch {
		return { ok: false, reason: 'Gemini answered with something other than the requested JSON', usage };
	}
}

// A refusal that every later request would get too: the key, billing, the model or the request.
function isFatal(err: unknown): boolean {
	return err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
}

function abortable(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', stop);
			resolve();
		}, ms);
		const stop = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		signal.addEventListener('abort', stop, { once: true });
	});
}

function aborted(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

export class GeminiApi implements Gemini {
	readonly #ai: GoogleGenAI;
	readonly #key: string;
	// The call's signal, for the upload's own requests. @google/genai 3.6.1 drops the abortSignal
	// given to files.upload, so it is added here to each request under /upload/ but the last: that
	// one is let finish, so a file Gemini makes from it after a cancel is still seen and deleted,
	// and after a cancel it is not sent at all. The signal is never cleared, since the SDK can retry
	// a chunk after upload() has given up on it; other requests never get it, so the delete after
	// a cancel still goes through.
	#uploadSignal: AbortSignal | undefined;

	// fetch is for the tests, which stand in for Gemini without the network.
	constructor(apiKey: string, fetch: typeof globalThis.fetch = globalThis.fetch) {
		this.#key = apiKey;
		const send = (input: string | URL | Request, init?: RequestInit) => {
			const request = input instanceof Request ? input : undefined;
			const cancel = new URL(request?.url ?? String(input)).pathname.startsWith('/upload/') ? this.#uploadSignal : undefined;
			const command = new Headers(init?.headers ?? request?.headers).get('x-goog-upload-command') ?? '';
			const last = cancel !== undefined && command.includes('finalize');
			if (last && cancel.aborted) return Promise.reject(cancel.reason);
			const signal = cancel && !last ? (init?.signal ? AbortSignal.any([init.signal, cancel]) : cancel) : init?.signal;
			// Bun drops a connection that is idle for 5 minutes, and a long window can take longer to
			// answer, so the SDK's per-request timeout is the only bound.
			return fetch(input, { ...init, signal, timeout: false } as RequestInit);
		};
		this.#ai = new GoogleGenAI({
			apiKey,
			vertexai: false,
			enterprise: false,
			httpOptions: { baseUrl: BASE_URL, apiVersion: 'v1beta', timeout: REQUEST_TIMEOUT_MS, retryOptions: { attempts: 3 }, fetch: send as typeof globalThis.fetch },
		});
	}

	// The error's own words, without the key: an HTTP status and Gemini's message, or the exception.
	#reason(err: unknown): string {
		let text: string;
		if (err instanceof ApiError) {
			// The SDK puts Gemini's error body in the message, wrapped once more when it was not sent as JSON.
			let message = err.message;
			for (let depth = 0; depth < 2; depth++) {
				try {
					const inner = (JSON.parse(message) as { error?: { message?: unknown } }).error?.message;
					if (typeof inner !== 'string') break;
					message = inner;
				} catch {
					break;
				}
			}
			text = `HTTP ${err.status}: ${message}`;
		} else {
			text = err instanceof Error ? err.message : String(err);
		}
		return text.replaceAll(this.#key, '<redacted>').replace(/\s+/g, ' ').slice(0, 500);
	}

	async upload(media: Media, signal: AbortSignal): Promise<Remote> {
		let file;
		try {
			signal.throwIfAborted();
			this.#uploadSignal = signal;
			// The open file the probe read, as a Blob, under a neutral display name: given a path, the
			// SDK would also send the file's own name, in an X-Goog-Upload-File-Name header.
			const upload = this.#ai.files.upload({ file: new FileBlob(media), config: { mimeType: media.mimeType, displayName: 'claudini' } });
			// A cancel ends the wait at once rather than after the SDK's retries. Should the upload
			// still finish, the file it made is deleted.
			upload.then(
				made => {
					if (signal.aborted && made?.name) void this.remove({ name: made.name, uri: made.uri ?? '' });
				},
				() => {},
			);
			file = await Promise.race([upload, aborted(signal)]);
		} catch (err) {
			if (signal.aborted) throw new FatalError(`uploading ${media.name} was cancelled`);
			throw new FatalError(`uploading ${media.name} to Gemini failed: ${this.#reason(err)}`);
		}
		if (!file?.name || !file.uri) throw new FatalError('Gemini accepted the upload but returned no file name');
		const remote = { name: file.name, uri: file.uri };
		try {
			const deadline = Date.now() + Math.min(Math.max(120, 2 * media.duration), 1800) * 1000;
			while (file.state === FileState.PROCESSING || file.state === FileState.STATE_UNSPECIFIED) {
				if (Date.now() > deadline) throw new FatalError(`Gemini was still processing ${media.name} at the deadline`);
				await abortable(POLL_MS, signal);
				file = await this.#ai.files.get({ name: remote.name, config: { abortSignal: signal } });
			}
			if (file.state !== FileState.ACTIVE) {
				throw new FatalError(`Gemini could not process ${media.name} (${file.state}${file.error?.message ? `: ${this.#reason(new Error(file.error.message))}` : ''})`);
			}
			return remote;
		} catch (err) {
			await this.remove(remote);
			throw err instanceof FatalError ? err : new FatalError(`waiting for Gemini to process ${media.name} failed: ${this.#reason(err)}`);
		}
	}

	async describe(remote: Remote, media: Media, window: Window, options: DescribeOptions): Promise<Outcome> {
		const part: Part = { fileData: { fileUri: remote.uri, mimeType: media.mimeType } };
		if (!options.whole) {
			const clip = { startOffset: `${+window.start.toFixed(3)}s`, endOffset: `${+window.end.toFixed(3)}s` };
			if (media.kind === 'video') part.videoMetadata = clip;
			else part.audioMetadata = clip;
		}
		let response;
		try {
			response = await this.#ai.models.generateContent({
				model: options.model,
				contents: [{ role: 'user', parts: [part, { text: prompt(media, window, options) }] }],
				config: {
					abortSignal: options.signal,
					responseMimeType: 'application/json',
					responseJsonSchema: SCHEMA,
					mediaResolution: RESOLUTIONS[options.resolution],
					thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
					maxOutputTokens: MAX_OUTPUT_TOKENS,
				},
			});
		} catch (err) {
			if (isFatal(err)) throw new FatalError(`Gemini refused the request: ${this.#reason(err)}`);
			return { ok: false, reason: this.#reason(err), usage: NO_USAGE };
		}
		return read(response);
	}

	async remove(remote: Remote): Promise<void> {
		try {
			await this.#ai.files.delete({ name: remote.name });
		} catch (err) {
			console.error(`claudini: could not delete ${remote.name}, which Gemini deletes on its own within 48 hours: ${this.#reason(err)}`);
		}
	}
}
