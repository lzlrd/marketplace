// Turns the windows' answers into one Markdown result, every time in seconds from the start of
// the file. merge.ts decides which window's copy of each entry is kept.

import type { Answer, Resolution, Usage, Window } from './gemini.ts';
import type { Media } from './media.ts';
import { merge, wordsOf, type Entry, type Side } from './merge.ts';
import { formatDuration, formatTime, parseTime } from './time.ts';

// window is the part a request answers for; clip is what Gemini was given, which reaches into
// the neighbouring windows. stopped marks an answer whose transcript ended at the window's end,
// well before the clip's, so later windows answer for everything after that.
export type Part = { window: Window; clip: Window; answer: Answer; stopped?: true } | { window: Window; reason: string };

export interface Result {
	media: Media;
	whole: Window;
	parts: Part[];
	usage: Usage;
	model: string;
	resolution: Resolution;
	focus?: string;
}

// Gemini answered every live check with times from the start of the file, as it is asked to.
// An answer with two or more times before its clip, and none past the clip's length, has counted
// from the clip's own start instead, so it is moved forward; one stray early time in a file-time
// answer does not move it. The prompt shows the clip in whole seconds, so that is what is
// compared. Each time is then held inside the clip. A time that cannot be read is undefined.
function clock(answer: Answer, clip: Window): (text: string) => number | undefined {
	const times = [
		...answer.timeline.flatMap(t => [t.start, t.end]),
		...answer.transcript.flatMap(t => [t.start, t.end]),
		...answer.on_screen_text.map(t => t.at),
	].map(parseTime).filter(t => t !== undefined);
	const from = Math.floor(clip.start);
	const relative = times.filter(t => t < from).length >= 2 && Math.max(...times) <= Math.ceil(clip.end) - from + 1;
	const shift = relative ? clip.start : 0;
	return text => {
		const time = parseTime(text);
		return time === undefined ? undefined : Math.min(Math.max(time + shift, clip.start), clip.end);
	};
}

// Where the last line of an answer's transcript ends, or undefined when it has none.
export function heardUntil(answer: Answer, clip: Window): number | undefined {
	const time = clock(answer, clip);
	const times = answer.transcript.flatMap(t => [time(t.start), time(t.end)]).filter(t => t !== undefined);
	return times.length ? Math.max(...times) : undefined;
}

const line = (text: string) => text.replace(/\s+/g, ' ').trim();

export function render(result: Result): string {
	const { media, whole, parts, usage } = result;
	const long = media.duration >= 3600;
	const at = (seconds: number) => formatTime(seconds, long);
	// Ends round up, so a range never stops short of what it covers.
	const span = (a: number, b: number) => `${at(a)}-${at(Math.ceil(b))}`;
	const answered = parts.filter(p => 'answer' in p);
	const several = parts.length > 1;

	const kind = media.kind === 'video' ? (media.hasAudio ? 'Video' : 'Video with no audio track') : 'Audio';
	const size = media.width && media.height ? `, ${media.width}x${media.height}` : '';
	const extent = whole.start === 0 && whole.end === media.duration ? 'in full' : `from ${at(whole.start)} to ${at(Math.ceil(whole.end))}`;
	const detail = media.kind === 'video' ? ` at ${result.resolution} resolution` : '';
	const windows = several ? ` in ${parts.length} windows` : '';
	const out = [`# ${media.name}`, ''];
	out.push(`${kind}, ${formatDuration(media.duration)}${size}. Described ${extent} by ${result.model}${detail}${windows}. Tokens: ${usage.input.toLocaleString('en-GB')} in, ${usage.output.toLocaleString('en-GB')} out.`);
	if (several) out.push('', 'Each window was described on its own, so speaker labels can differ between windows.');

	const section = (title: string, lines: string[], empty: string) => out.push('', `## ${title}`, '', ...(lines.length ? lines : [empty]));
	const prefix = (window: Window) => (several ? `[${span(window.start, window.end)}] ` : '');

	if (result.focus) {
		section('Answer', answered.filter(p => line(p.answer.answer)).map(p => `${prefix(p.window)}${line(p.answer.answer)}`), 'Gemini gave no answer.');
	}
	section('Summary', answered.map(p => `${prefix(p.window)}${line(p.answer.summary)}`), 'No summary.');

	// One Side per window for each kind of entry, null for a window that failed. A start that
	// cannot be read is put at its window's start, and an end before its start at the start.
	const sides = (pick: (answer: Answer, start: (text: string) => number, end: (from: number, text: string) => number) => Entry[]) =>
		parts.map((part): Side | null => {
			if (!('answer' in part)) return null;
			const time = clock(part.answer, part.clip);
			const start = (text: string) => time(text) ?? part.window.start;
			const end = (from: number, text: string) => Math.max(from, time(text) ?? from);
			const entries = pick(part.answer, start, end);
			if (!part.stopped) return { window: part.window, clip: part.clip, entries };
			const to = part.window.end;
			return { window: part.window, clip: { start: part.clip.start, end: to }, entries: entries.filter(e => e.start <= to).map(e => ({ ...e, end: Math.min(e.end, to) })) };
		});
	const timeline = merge('timeline', sides((a, start, end) => a.timeline.map(t => {
		const from = start(t.start);
		return { start: from, end: end(from, t.end), words: new Set<string>(), body: line(t.description) };
	})));
	const transcript = merge('transcript', sides((a, start, end) => a.transcript.map(t => {
		const from = start(t.start);
		return { start: from, end: end(from, t.end), words: wordsOf(t.text), body: `${line(t.speaker) || 'Unknown speaker'}: ${line(t.text)}` };
	})));
	const screen = merge('screen', sides((a, start) => a.on_screen_text.map(t => {
		const shown = start(t.at);
		return { start: shown, end: shown, words: wordsOf(t.text), body: line(t.text) };
	})));

	const languages = new Set<string>();
	for (const part of answered) {
		for (const code of part.answer.language.split(',')) {
			const value = code.trim();
			if (value && value.toLowerCase() !== 'none' && value.toLowerCase() !== 'und') languages.add(value);
		}
	}
	section('Timeline', timeline.map(e => `- ${span(e.start, e.end)} ${e.body}`), 'No timeline.');
	const said = transcript.map(e => `- ${span(e.start, e.end)} ${e.body}`);
	section('Transcript', said.length ? [`Languages: ${[...languages].join(', ') || 'unknown'}`, '', ...said] : [], 'No speech.');
	if (media.kind === 'video') section('On-screen text', screen.map(e => `- ${at(e.start)} ${e.body}`), 'No on-screen text.');

	const gaps = parts.filter(p => 'reason' in p);
	if (gaps.length) {
		section('Gaps', gaps.map(p => `- ${span(p.window.start, p.window.end)} was not described: ${line(p.reason)}. Ask again with start ${at(p.window.start)} and end ${at(Math.ceil(p.window.end))}.`), '');
	}
	return `${out.join('\n')}\n`;
}
