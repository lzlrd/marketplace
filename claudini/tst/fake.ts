// A stand-in for Gemini that answers from a function and records what it was asked.

import type { Answer, DescribeOptions, Gemini, Outcome, Remote, Window } from '../src/gemini.ts';
import type { Media } from '../src/media.ts';
import { formatTime } from '../src/time.ts';

export const mmss = (s: number) => formatTime(s, false);

// An answer that names its own window, with times from the start of the file, or from the
// window's start when shift is the window's start.
export function answerFor(window: Window, shift = 0): Answer {
	const a = window.start - shift;
	const b = window.end - shift;
	return {
		language: 'en',
		summary: `summary ${mmss(window.start)}`,
		answer: `answer ${mmss(window.start)}`,
		timeline: [{ start: mmss(a), end: mmss(b), description: `scene ${mmss(window.start)}` }],
		transcript: [{ start: mmss(a), end: mmss(b), speaker: 'Speaker 1', text: `words ${mmss(window.start)}` }],
		on_screen_text: [{ at: mmss(a), text: `TEXT ${mmss(window.start)}` }],
	};
}

export type Respond = (window: Window, options: DescribeOptions) => Promise<Outcome> | Outcome;

export class Fake implements Gemini {
	uploads = 0;
	removed: string[] = [];
	calls: { window: Window; options: DescribeOptions }[] = [];
	media: Media | undefined;
	busy = 0;
	mostBusy = 0;

	constructor(private respond: Respond = w => ({ ok: true, answer: answerFor(w), usage: { input: 10, output: 2 } })) {}

	async upload(media: Media, _signal: AbortSignal): Promise<Remote> {
		this.uploads++;
		this.media = media;
		return { name: 'files/fake', uri: 'https://example.invalid/files/fake' };
	}

	async describe(_remote: Remote, _media: Media, window: Window, options: DescribeOptions): Promise<Outcome> {
		this.calls.push({ window, options });
		this.mostBusy = Math.max(this.mostBusy, ++this.busy);
		try {
			return await this.respond(window, options);
		} finally {
			this.busy--;
		}
	}

	async remove(remote: Remote): Promise<void> {
		this.removed.push(remote.name);
	}
}
