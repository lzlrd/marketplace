// One describe_media call: probe the file, upload it once, describe it window by window, delete
// it, and render what came back as Markdown.

// Every window is a separate request against the one upload, run a few at a time. Each request's
// clip reaches OVERLAP_S into the windows either side, so a sentence that crosses a boundary is
// heard whole, and render.ts keeps each entry once, from the window that heard it whole. A window
// whose answer hits the output limit is split in half and asked again, down to MIN_WINDOW_S. So is
// the rest of a window whose transcript stops MIN_WINDOW_S or more before its end, because Gemini
// can give up on a long video's transcript and still report a clean finish. Any window that still
// fails is reported as a gap with its reason, never left out. The upload is deleted, and the open
// file closed, whatever happens, including on cancellation.

import { FatalError, type Gemini, type Outcome, type Resolution, type Usage, type Window } from './gemini.ts';
import { probe, resolvePath, type Media } from './media.ts';
import { heardUntil, render, type Part } from './render.ts';
import { formatDuration, parseTime } from './time.ts';

export const WINDOW_S = 20 * 60;
export const MIN_WINDOW_S = 60;
export const OVERLAP_S = 30;
const CONCURRENCY = 3;

export interface Request {
	path: string;
	focus?: string;
	start?: string;
	end?: string;
	resolution: Resolution;
}

export interface Options {
	gemini: Gemini;
	model: string;
	signal: AbortSignal;
	projectDir?: string;
	// Called with a count that only goes up, so it can feed MCP progress notifications.
	progress?: (done: number, total: number, message: string) => void;
	windowSeconds?: number;
	minWindowSeconds?: number;
	overlapSeconds?: number;
}

function range(media: Media, request: Request): Window {
	const read = (name: string, text: string | undefined, fallback: number) => {
		if (text === undefined || text.trim() === '') return fallback;
		const value = parseTime(text);
		if (value === undefined) throw new Error(`${name} "${text}" is not a time; use seconds (90) or [H:]MM:SS (1:30)`);
		return value;
	};
	const start = read('start', request.start, 0);
	const end = Math.min(read('end', request.end, media.duration), media.duration);
	if (start >= media.duration) throw new Error(`start ${request.start} is at or past the end of ${media.name}, which runs ${formatDuration(media.duration)}`);
	if (end <= start) throw new Error(`end ${request.end} is not after start ${request.start ?? '0'}`);
	return { start, end };
}

function split(whole: Window, size: number): Window[] {
	const windows: Window[] = [];
	for (let start = whole.start; start < whole.end; start += size) windows.push({ start, end: Math.min(start + size, whole.end) });
	// A last window of a few seconds is folded into the one before it.
	const last = windows.at(-1)!;
	if (windows.length > 1 && last.end - last.start < size / 10) {
		windows.pop();
		windows.at(-1)!.end = last.end;
	}
	return windows;
}

export async function describeMedia(request: Request, options: Options): Promise<string> {
	const path = resolvePath(request.path, options.projectDir);
	const media = await probe(path, options.signal);
	try {
		return await describeOpen(media, request, options);
	} finally {
		await media.file.close();
	}
}

async function describeOpen(media: Media, request: Request, options: Options): Promise<string> {
	const whole = range(media, request);
	const windows = split(whole, options.windowSeconds ?? WINDOW_S);
	const minimum = options.minWindowSeconds ?? MIN_WINDOW_S;
	const overlap = options.overlapSeconds ?? OVERLAP_S;
	const usage: Usage = { input: 0, output: 0 };
	const cancelled = () => new Error('the call was cancelled');

	let done = 0;
	let total = windows.length + 1;
	const step = (message: string) => options.progress?.(++done, total, message);

	// Cancels the other windows when one of them gets a refusal that every request would get.
	const stop = new AbortController();
	const signal = AbortSignal.any([options.signal, stop.signal]);

	let remote;
	try {
		remote = await options.gemini.upload(media, signal);
	} catch (err) {
		throw options.signal.aborted ? cancelled() : err;
	}
	try {
		step(`Uploaded ${media.name}`);
		const queue = [...windows];
		const parts: Part[] = [];
		let fatal: unknown;
		const clipOf = (w: Window): Window => ({ start: Math.max(whole.start, w.start - overlap), end: Math.min(whole.end, w.end + overlap) });

		const worker = async () => {
			while (queue.length && !fatal && !signal.aborted) {
				const window = queue.shift()!;
				const clip = clipOf(window);
				let outcome: Outcome;
				try {
					outcome = await options.gemini.describe(remote, media, clip, {
						model: options.model,
						resolution: request.resolution,
						focus: request.focus,
						whole: clip.start === 0 && clip.end === media.duration,
						signal,
					});
				} catch (err) {
					if (signal.aborted && !fatal) break;
					fatal = err;
					stop.abort();
					break;
				}
				usage.input += outcome.usage.input;
				usage.output += outcome.usage.output;
				// Where to ask again from: the start when the answer was too long, or where its transcript
				// stopped. An empty transcript is taken to mean that nobody speaks.
				const until = outcome.ok ? heardUntil(outcome.answer, clip) : outcome.tooLong ? window.start : undefined;
				const from = Math.max(window.start, until ?? window.end);
				const left = window.end - from;
				if (left >= minimum && window.end - window.start >= 2 * minimum) {
					if (outcome.ok && from > window.start) parts.push({ window: { start: window.start, end: from }, clip, answer: outcome.answer, stopped: true });
					const again = split({ start: from, end: window.end }, left >= 2 * minimum ? left / 2 : left);
					queue.unshift(...again);
					total += again.length;
					step(`Asking again for ${formatDuration(from)}-${formatDuration(window.end)}, ${outcome.ok ? 'where the transcript stopped' : 'whose answer was too long'}`);
					spawn();
					continue;
				}
				parts.push(outcome.ok ? { window, clip, answer: outcome.answer } : { window, reason: outcome.reason });
				step(`Described ${formatDuration(window.start)}-${formatDuration(window.end)}`);
			}
		};
		// A worker stops when the queue is empty, so a split starts more, up to CONCURRENCY.
		let active = 0;
		const running: Promise<void>[] = [];
		const spawn = () => {
			while (active < CONCURRENCY && queue.length > 0) {
				active++;
				running.push(worker().finally(() => active--));
			}
		};
		spawn();
		for (let i = 0; i < running.length; i++) await running[i];

		if (fatal) throw fatal;
		if (options.signal.aborted) throw cancelled();
		if (!parts.some(p => 'answer' in p)) {
			const reasons = [...new Set(parts.map(p => ('reason' in p ? p.reason : '')))].join('; ');
			throw new FatalError(`Gemini described no part of ${media.name}: ${reasons}`);
		}
		parts.sort((a, b) => a.window.start - b.window.start);
		return render({ media, whole, parts, usage, model: options.model, resolution: request.resolution, focus: request.focus });
	} finally {
		await options.gemini.remove(remote);
	}
}
