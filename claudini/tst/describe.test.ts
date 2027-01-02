// describeMedia against a fake Gemini, over the real fixtures and the real ffprobe.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeMedia, type Options, type Request } from '../src/describe.ts';
import { FatalError, type Gemini, type Outcome, type Window } from '../src/gemini.ts';
import { answerFor, Fake, mmss } from './fake.ts';

const fixtures = join(import.meta.dir, 'fixtures');
const VIDEO = join(fixtures, 'talk.mp4');
const AUDIO = join(fixtures, 'talk.mp3');

function run(gemini: Gemini, request: Partial<Request> = {}, options: Partial<Options> = {}) {
	return describeMedia({ path: VIDEO, resolution: 'high', ...request }, { gemini, model: 'gemini-test', signal: new AbortController().signal, ...options });
}

test('a short file is one request for the whole file, and the upload is removed', async () => {
	const fake = new Fake();
	const text = await run(fake);
	expect(fake.uploads).toBe(1);
	expect(fake.calls).toHaveLength(1);
	expect(fake.calls[0]!.options).toMatchObject({ whole: true, model: 'gemini-test', resolution: 'high' });
	expect(fake.removed).toEqual(['files/fake']);
	expect(text).toStartWith('# talk.mp4\n\nVideo, 00:10, 1280x720. Described in full by gemini-test at high resolution. Tokens: 10 in, 2 out.\n');
	for (const heading of ['## Summary', '## Timeline', '## Transcript', '## On-screen text']) expect(text).toContain(heading);
	expect(text).not.toContain('## Answer');
	expect(text).toContain('- 00:00-00:09 Speaker 1: words 00:00');
	expect(text).toContain('- 00:00 TEXT 00:00');
	expect(text).toContain('Languages: en');
});

test('a long file is described in windows, merged in order', async () => {
	// Finishing out of order must not reorder the result.
	const fake = new Fake(async w => {
		await Bun.sleep(w.start === 0 ? 30 : 0);
		return { ok: true, answer: answerFor(w), usage: { input: 10, output: 2 } };
	});
	const text = await run(fake, {}, { overlapSeconds: 0, windowSeconds: 4 });
	expect(fake.calls.map(c => c.window)).toEqual([{ start: 0, end: 4 }, { start: 4, end: 8 }, { start: 8, end: expect.closeTo(9.83, 1) }]);
	expect(fake.calls.every(c => !c.options.whole)).toBe(true);
	expect(text).toContain('in 3 windows. Tokens: 30 in, 6 out.');
	expect(text).toContain('speaker labels can differ between windows');
	expect(text.indexOf('words 00:00')).toBeLessThan(text.indexOf('words 00:04'));
	expect(text.indexOf('words 00:04')).toBeLessThan(text.indexOf('words 00:08'));
	expect(text).toContain('[00:04-00:08] summary 00:04');
});

test('each window\'s clip reaches into its neighbours, and each entry is kept once', async () => {
	const fake = new Fake(w => {
		const answer = answerFor(w);
		answer.transcript = [];
		for (let t = Math.ceil(w.start); t <= Math.floor(w.end); t++) answer.transcript.push({ start: mmss(t), end: mmss(t), speaker: 'Speaker 1', text: `second ${t}` });
		return { ok: true, answer, usage: { input: 1, output: 1 } };
	});
	const text = await run(fake, {}, { windowSeconds: 4, overlapSeconds: 2 });
	expect(fake.calls.map(c => c.window)).toEqual([{ start: 0, end: 6 }, { start: 2, end: expect.closeTo(9.83, 1) }, { start: 6, end: expect.closeTo(9.83, 1) }]);
	const said = [...text.matchAll(/Speaker 1: second (\d+)/g)].map(m => Number(m[1]));
	expect(said).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('a sliver at the end is folded into the window before it', async () => {
	const fake = new Fake();
	await run(fake, {}, { overlapSeconds: 0, windowSeconds: 9 });
	expect(fake.calls).toHaveLength(1);
	expect(fake.calls[0]!.options.whole).toBe(true);
});

test('an answer that hits the output limit is split until it fits', async () => {
	const fake = new Fake(w => (w.end - w.start > 3 ? { ok: false, reason: 'too long', usage: { input: 1, output: 1 }, tooLong: true } : { ok: true, answer: answerFor(w), usage: { input: 10, output: 2 } }));
	const seen: [number, number][] = [];
	const text = await run(fake, {}, { overlapSeconds: 0, windowSeconds: 8, minWindowSeconds: 1, progress: (done, total) => seen.push([done, total]) });
	expect(text).not.toContain('## Gaps');
	const described = fake.calls.filter(c => c.window.end - c.window.start <= 3).map(c => c.window).sort((a, b) => a.start - b.start);
	expect(described[0]!.start).toBe(0);
	for (let i = 1; i < described.length; i++) expect(described[i]!.start).toBe(described[i - 1]!.end);
	expect(described.at(-1)!.end).toBeCloseTo(9.83, 1);
	for (let i = 1; i < seen.length; i++) expect(seen[i]![0]).toBeGreaterThan(seen[i - 1]![0]);
	expect(seen.at(-1)![0]).toBe(seen.at(-1)![1]);
	expect(text).toContain('Tokens: 53 in, 13 out.');
	// The halves of a split run side by side, not one after another.
	expect(fake.mostBusy).toBeGreaterThan(1);
});

test('a window that cannot be split further, or fails, is reported as a gap', async () => {
	const fake = new Fake(w => {
		if (w.start === 0) return { ok: false, reason: 'the answer reached the output limit', usage: { input: 1, output: 1 }, tooLong: true };
		if (w.start === 4) return { ok: false, reason: 'HTTP 503: overloaded', usage: { input: 0, output: 0 } };
		return { ok: true, answer: answerFor(w), usage: { input: 10, output: 2 } };
	});
	const text = await run(fake, {}, { overlapSeconds: 0, windowSeconds: 4, minWindowSeconds: 4 });
	expect(text).toContain('## Gaps');
	expect(text).toContain('- 00:00-00:04 was not described: the answer reached the output limit. Ask again with start 00:00 and end 00:04.');
	expect(text).toContain('- 00:04-00:08 was not described: HTTP 503: overloaded.');
	expect(text).toContain('words 00:08');
	expect(text).toContain('Tokens: 11 in, 3 out.');
	expect(fake.removed).toHaveLength(1);
});

test('when no window is described the call fails with the reasons', async () => {
	const fake = new Fake(() => ({ ok: false, reason: 'HTTP 503: overloaded', usage: { input: 0, output: 0 } }));
	await expect(run(fake, {}, { overlapSeconds: 0, windowSeconds: 4 })).rejects.toThrow('Gemini described no part of talk.mp4: HTTP 503: overloaded');
	expect(fake.removed).toHaveLength(1);
});

test('a refusal stops the other windows and still removes the upload', async () => {
	const aborted: boolean[] = [];
	const fake = new Fake(async (w, options) => {
		if (w.start === 0) throw new FatalError('Gemini refused the request: HTTP 403: denied');
		await Bun.sleep(20);
		aborted.push(options.signal.aborted);
		return { ok: true, answer: answerFor(w), usage: { input: 1, output: 1 } };
	});
	await expect(run(fake, {}, { overlapSeconds: 0, windowSeconds: 2 })).rejects.toThrow('HTTP 403: denied');
	expect(aborted.every(Boolean)).toBe(true);
	expect(fake.calls.length).toBeLessThan(5);
	expect(fake.removed).toHaveLength(1);
});

test('cancelling the call removes the upload', async () => {
	const controller = new AbortController();
	const fake = new Fake(async (w, options) => {
		controller.abort();
		return options.signal.aborted ? { ok: false, reason: 'aborted', usage: { input: 0, output: 0 } } : { ok: true, answer: answerFor(w), usage: { input: 1, output: 1 } };
	});
	await expect(run(fake, {}, { signal: controller.signal })).rejects.toThrow('the call was cancelled');
	expect(fake.removed).toHaveLength(1);
});

test('a failed upload leaves nothing to remove', async () => {
	const fake = new Fake();
	fake.upload = async () => {
		throw new FatalError('uploading talk.mp4 to Gemini failed: HTTP 400: bad');
	};
	await expect(run(fake)).rejects.toThrow('HTTP 400: bad');
	expect(fake.removed).toHaveLength(0);
});

test('start and end limit the part described', async () => {
	const fake = new Fake();
	const text = await run(fake, { start: '0:05', end: '8' });
	expect(fake.calls.map(c => c.window)).toEqual([{ start: 5, end: 8 }]);
	expect(fake.calls[0]!.options.whole).toBe(false);
	expect(text).toContain('Described from 00:05 to 00:08');
	const late = new Fake();
	await run(late, { end: '1:00' });
	expect(late.calls[0]!.options.whole).toBe(true);
});

test('bad ranges are refused before anything is uploaded', async () => {
	const fake = new Fake();
	await expect(run(fake, { start: '0:20' })).rejects.toThrow('is at or past the end of talk.mp4, which runs 00:10');
	await expect(run(fake, { start: '5', end: '4' })).rejects.toThrow('end 4 is not after start 5');
	await expect(run(fake, { start: 'soon' })).rejects.toThrow('start "soon" is not a time');
	expect(fake.uploads).toBe(0);
});

test('times counted from a window\'s own start are moved to the file\'s', async () => {
	const fake = new Fake(w => ({ ok: true, answer: answerFor(w, w.start), usage: { input: 1, output: 1 } }));
	const text = await run(fake, {}, { overlapSeconds: 0, windowSeconds: 4 });
	expect(text).toContain('- 00:04-00:08 Speaker 1: words 00:04');
	expect(text).toContain('- 00:08 TEXT 00:08');
});

test('times outside a window are held inside it, and unreadable ones go to its start', async () => {
	const fake = new Fake(w => {
		const answer = answerFor(w);
		answer.transcript.push({ start: '59:00', end: 'later', speaker: '', text: 'stray' });
		return { ok: true, answer, usage: { input: 1, output: 1 } };
	});
	const text = await run(fake, { start: '2', end: '6' });
	expect(text).toContain('- 00:06-00:06 Unknown speaker: stray');
});

test('a focus question gets its own section', async () => {
	const fake = new Fake();
	const text = await run(fake, { focus: 'What is the total?' });
	expect(fake.calls[0]!.options.focus).toBe('What is the total?');
	expect(text).toContain('## Answer\n\nanswer 00:00');
});

test('audio has no on-screen text section and no resolution', async () => {
	const fake = new Fake();
	const text = await run(fake, { path: AUDIO });
	expect(text).toStartWith('# talk.mp3\n\nAudio, 00:10. Described in full by gemini-test. Tokens');
	expect(text).not.toContain('## On-screen text');
});

test('an empty transcript reads as no speech', async () => {
	const fake = new Fake(w => ({ ok: true, answer: { ...answerFor(w), transcript: [], language: 'none' }, usage: { input: 1, output: 1 } }));
	const text = await run(fake, { path: join(fixtures, 'silent.mp4') });
	expect(text).toContain('Video with no audio track, 00:10, 1280x720.');
	expect(text).toContain('## Transcript\n\nNo speech.');
});

test('a relative path resolves against the project directory', async () => {
	const fake = new Fake();
	expect(await run(fake, { path: 'fixtures/talk.mp4' }, { projectDir: import.meta.dir })).toStartWith('# talk.mp4');
	await expect(run(fake, { path: 'fixtures/talk.mp4' }, { projectDir: '' })).rejects.toThrow('CLAUDE_PROJECT_DIR');
});

test('a split of a single window runs its halves side by side', async () => {
	const fake = new Fake(async w => {
		await Bun.sleep(10);
		return w.end - w.start > 3 ? { ok: false, reason: 'too long', usage: { input: 1, output: 1 }, tooLong: true } : { ok: true, answer: answerFor(w), usage: { input: 1, output: 1 } };
	});
	await run(fake, {}, { overlapSeconds: 0, windowSeconds: 20, minWindowSeconds: 1 });
	expect(fake.calls[0]!.window.end).toBeCloseTo(9.83, 1);
	expect(fake.mostBusy).toBe(3);
});

test('cancelling a call with several windows sends no further requests', async () => {
	const controller = new AbortController();
	const fake = new Fake(async () => {
		controller.abort();
		await Bun.sleep(5);
		return { ok: false, reason: 'aborted', usage: { input: 0, output: 0 } };
	});
	await expect(run(fake, {}, { signal: controller.signal, windowSeconds: 2, overlapSeconds: 0 })).rejects.toThrow('the call was cancelled');
	expect(fake.calls).toHaveLength(1);
	expect(fake.removed).toHaveLength(1);
});

test('a call cancelled during the upload reports the cancel and removes nothing', async () => {
	const controller = new AbortController();
	const fake = new Fake();
	fake.upload = async () => {
		controller.abort();
		throw new FatalError('uploading talk.mp4 was cancelled');
	};
	await expect(run(fake, {}, { signal: controller.signal })).rejects.toThrow('the call was cancelled');
	expect(fake.removed).toHaveLength(0);
});

test('the open file is closed whether the call succeeds or fails', async () => {
	const ok = new Fake();
	await run(ok);
	expect(ok.media!.file.fd).toBe(-1);
	const failing = new Fake(() => ({ ok: false, reason: 'no', usage: { input: 0, output: 0 } }));
	await expect(run(failing)).rejects.toThrow('described no part');
	expect(failing.media!.file.fd).toBe(-1);
	const refused = new Fake();
	refused.upload = async media => {
		refused.media = media;
		throw new FatalError('refused');
	};
	await expect(run(refused)).rejects.toThrow('refused');
	expect(refused.media!.file.fd).toBe(-1);
});

// 21:26 of blank video with sound, as long as the one whose transcript once came back ending at 01:12.
let dir: string;
let long: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'claudini-describe-'));
	long = join(dir, 'long.mp4');
	const proc = Bun.spawn(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:r=1', '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '1286', '-c:v', 'mpeg4', '-c:a', 'aac', long], { stdout: 'ignore', stderr: 'inherit' });
	expect(await proc.exited).toBe(0);
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

// What Gemini would say of a clip: a sentence and a slide every five seconds, and one scene. The
// sentences stop at until, and everything else covers the whole clip.
function listen(clip: Window, until: number, shift = 0): Outcome {
	const answer = answerFor(clip, shift);
	answer.transcript = [];
	answer.on_screen_text = [];
	for (let t = 5 * Math.ceil(clip.start / 5); t < clip.end; t += 5) {
		answer.on_screen_text.push({ at: mmss(t - shift), text: `slide ${t / 5}` });
		if (t + 5 <= until) answer.transcript.push({ start: mmss(t - shift), end: mmss(t + 5 - shift), speaker: 'Speaker 1', text: `sentence ${t / 5}` });
	}
	return { ok: true, answer, usage: { input: 1, output: 1 } };
}

const numbers = (text: string, word: string) => [...text.matchAll(new RegExp(`${word} (\\d+)`, 'g'))].map(m => Number(m[1]));
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);

test('a transcript that stops early is kept up to there, and the rest is asked for again', async () => {
	for (const stop of [10, 72]) {
		for (const relative of [false, true]) {
			// Gives up this far into any clip over ten minutes, as it did at 01:12 of 21:26.
			const fake = new Fake(clip => listen(clip, clip.end - clip.start > 600 ? clip.start + stop : clip.end, relative ? clip.start : 0));
			const seen: [number, number][] = [];
			const text = await run(fake, { path: long }, { progress: (done, total) => seen.push([done, total]) });
			expect(numbers(text, 'sentence')).toEqual(upTo(257));
			expect(numbers(text, 'slide')).toEqual(upTo(258));
			expect(text).toMatch(/## Timeline\n\n- 00:00-21:2\d scene 00:00\n\n## Transcript/);
			expect(text).not.toContain('## Gaps');
			expect(fake.calls.length).toBeLessThan(10);
			expect(seen.at(-1)![0]).toBe(seen.at(-1)![1]);
		}
	}
});

test('speech that ends early costs one more look at the rest, and is not a gap', async () => {
	const fake = new Fake(clip => listen(clip, 1200));
	const text = await run(fake, { path: long });
	expect(fake.calls.map(c => c.window)).toEqual([{ start: 0, end: expect.closeTo(1286, 0) }, { start: 1170, end: expect.closeTo(1286, 0) }]);
	expect(numbers(text, 'sentence')).toEqual(upTo(240));
	expect(text).not.toContain('## Gaps');
	// Nobody speaks at all: nothing to ask again for.
	const silent = new Fake(clip => listen(clip, 0));
	await run(silent, { path: long });
	expect(silent.calls).toHaveLength(1);
});

test('when asking again fails, what was heard is kept and the rest is a gap', async () => {
	const fake = new Fake(clip => (clip.start === 0 ? listen(clip, 72) : { ok: false, reason: 'HTTP 503: overloaded', usage: { input: 0, output: 0 } }));
	const text = await run(fake, { path: long });
	expect(numbers(text, 'sentence')).toEqual(upTo(14));
	expect(text).toContain('- 01:10-11:18 was not described: HTTP 503: overloaded. Ask again with start 01:10 and end 11:18.');
	expect(text).toContain('- 11:18-21:26 was not described');
});
