// Against the real Gemini API, so it runs only when asked: CLAUDINI_LIVE=1 with a key in
// CLAUDINI_GEMINI_API_KEY or GEMINI_API_KEY. A full run costs a few US cents.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { describeMedia } from '../src/describe.ts';
import { GeminiApi } from '../src/gemini.ts';
import { connect, text } from './stdio.ts';

const key = process.env.CLAUDINI_GEMINI_API_KEY || process.env.GEMINI_API_KEY || '';
const live = process.env.CLAUDINI_LIVE === '1' && key !== '';
const fixtures = join(import.meta.dir, 'fixtures');
const LONG = 180_000;

// What talk.mp4 says and shows; the voices are synthetic, so numbers may come back as digits or words.
const SPEECH = ['pineapple', /\b42\b|forty[- ]two/i, /9:30|nine[- ]thirty/i, 'tuesday', 'second speaker'];
const SCREEN = ['INVOICE 7781', '314.15 GBP', 'Q3 ROADMAP', 'Ship claudini by Friday'];

// The Transcript section alone, so a summary that mentions the words cannot satisfy a check.
function transcript(output: string): string {
	const start = output.indexOf('## Transcript');
	const end = output.indexOf('\n## ', start + 1);
	return start === -1 ? '' : output.slice(start, end === -1 ? undefined : end);
}

function expectAll(output: string, wanted: (string | RegExp)[]) {
	for (const want of wanted) {
		if (typeof want === 'string') expect(output.toLowerCase()).toContain(want.toLowerCase());
		else expect(output).toMatch(want);
	}
}

describe.skipIf(!live)('live Gemini', () => {
	const ai = new GoogleGenAI({ apiKey: key, vertexai: false, httpOptions: { apiVersion: 'v1beta' } });
	let dir: string;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'claudini-live-'));
		const ffmpeg = async (...args: string[]) => {
			const proc = Bun.spawn(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', ...args], { stderr: 'pipe' });
			expect(await proc.exited).toBe(0);
		};
		await ffmpeg('-i', join(fixtures, 'talk.mp3'), '-c:a', 'aac', join(dir, 'talk.m4a'));
		// talk.mp4, 110 s of black silence, then talk.mp4 again: speech at 0:00 and at 2:00.
		await ffmpeg('-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=25:d=110', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '110', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, 'gap.mp4'));
		const talk = join(fixtures, 'talk.mp4');
		await ffmpeg('-i', talk, '-i', join(dir, 'gap.mp4'), '-i', talk, '-filter_complex', '[0:v][0:a][1:v][1:a][2:v][2:a]concat=n=3:v=1:a=1[v][a]', '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(dir, 'long.mp4'));
	});

	afterAll(() => rm(dir, { recursive: true, force: true }));

	// Every upload is deleted when its call ends.
	afterEach(async () => {
		const left: string[] = [];
		for await (const file of await ai.files.list({ config: { pageSize: 100 } })) if (file.displayName === 'claudini') left.push(file.name ?? '');
		expect(left).toEqual([]);
	});

	test('a video: speech, both speakers and every piece of on-screen text, with progress and no key in stderr', async () => {
		const { client, stderr } = await connect({ CLAUDINI_GEMINI_API_KEY: key });
		const progress: number[] = [];
		const result = await client.callTool({ name: 'describe_media', arguments: { path: join(fixtures, 'talk.mp4') } }, undefined, { onprogress: p => progress.push(p.progress), timeout: LONG });
		await client.close();
		const output = text(result);
		expect(result.isError).toBeFalsy();
		expect(output).toStartWith('# talk.mp4\n\nVideo, 00:10, 1280x720. Described in full by gemini-4-hydrogen at high resolution.');
		expectAll(transcript(output), [...SPEECH, 'Speaker 1', 'Speaker 2']);
		expectAll(output.slice(output.indexOf('## On-screen text')), SCREEN);
		expect(output).not.toContain('## Gaps');
		expect(progress).toEqual([1, 2]);
		expect(stderr()).not.toContain(key);
		expect(output).not.toContain(key);
	}, LONG);

	test('an audio file, with a focus question', async () => {
		const { client } = await connect({ CLAUDINI_GEMINI_API_KEY: key });
		const result = await client.callTool({ name: 'describe_media', arguments: { path: join(fixtures, 'talk.mp3'), focus: 'What is the secret word?' } }, undefined, { timeout: LONG });
		await client.close();
		const output = text(result);
		expect(output).toStartWith('# talk.mp3\n\nAudio, 00:10.');
		expectAll(transcript(output), SPEECH);
		expect(output).toMatch(/## Answer\n\n.*pineapple/i);
		expect(output).not.toContain('## On-screen text');
	}, LONG);

	test('a video with no audio track gets no invented speech', async () => {
		const { client } = await connect({ CLAUDINI_GEMINI_API_KEY: key });
		const result = await client.callTool({ name: 'describe_media', arguments: { path: join(fixtures, 'silent.mp4'), resolution: 'low' } }, undefined, { timeout: LONG });
		await client.close();
		const output = text(result);
		expect(output).toContain('Video with no audio track');
		expect(output).toContain('## Transcript\n\nNo speech.');
		expectAll(output, ['INVOICE 7781', 'Q3 ROADMAP']);
	}, LONG);

	test('a clip of a video and of an M4A holds only that part, in file time', async () => {
		const gemini = new GeminiApi(key);
		const signal = new AbortController().signal;
		for (const path of [join(fixtures, 'talk.mp4'), join(dir, 'talk.m4a')]) {
			const output = await describeMedia({ path, start: '5', resolution: 'high' }, { gemini, model: 'gemini-4-hydrogen', signal });
			expect(output).toContain('Described from 00:05 to 00:10');
			expectAll(transcript(output), ['tuesday']);
			expect(transcript(output).toLowerCase()).not.toContain('pineapple');
			// The first line starts where the clip does; Gemini may split the speech into one line or more.
			expect(transcript(output)).toMatch(/\n\n- 00:0[4-6]-00:\d\d Speaker \d: /);
		}
	}, LONG);

	test('a file described in windows comes back whole and in order', async () => {
		const output = await describeMedia({ path: join(fixtures, 'talk.mp4'), resolution: 'medium' }, { gemini: new GeminiApi(key), model: 'gemini-4-hydrogen', signal: new AbortController().signal, windowSeconds: 4, minWindowSeconds: 1, overlapSeconds: 3 });
		expect(output).toContain('in 3 windows');
		expect(output).not.toContain('## Gaps');
		expectAll(transcript(output), SPEECH);
		// The overlap keeps each piece of on-screen text to the window it first appears in.
		const screen = output.slice(output.indexOf('## On-screen text'));
		for (const shown of SCREEN) expect({ shown, times: screen.split(shown).length - 1 }).toEqual({ shown, times: 1 });
		const said = transcript(output).toLowerCase();
		expect(said.indexOf('pineapple')).toBeGreaterThan(-1);
		expect(said.indexOf('pineapple')).toBeLessThan(said.indexOf('tuesday'));
	}, LONG);

	test('speech on a window boundary, heard by both overlapping requests, comes back once', async () => {
		// Windows of 0-1:00, 1:00-2:00 and 2:00-2:10 with the real 30-second overlap, so the second
		// round of speech, at 2:00, is heard by the last two requests.
		const output = await describeMedia({ path: join(dir, 'long.mp4'), resolution: 'low' }, { gemini: new GeminiApi(key), model: 'gemini-4-hydrogen', signal: new AbortController().signal, windowSeconds: 60 });
		expect(output).toContain('in 3 windows');
		expect(output).not.toContain('## Gaps');
		const said = transcript(output).toLowerCase();
		if (said.split('pineapple').length !== 3 || said.split('tuesday').length !== 3) console.error(output);
		expect(said.split('pineapple').length - 1).toBe(2);
		expect(said.split('tuesday').length - 1).toBe(2);
		expect(said).toMatch(/- 0[12]:[05]\d-02:\d\d speaker \d: hello from the claudini test/);
	}, LONG);

	test('a refused key is reported with the key redacted', async () => {
		const bad = `${key.slice(0, 10)}000000000000000000000000000`;
		const { client, stderr } = await connect({ CLAUDINI_GEMINI_API_KEY: bad });
		const result = await client.callTool({ name: 'describe_media', arguments: { path: join(fixtures, 'talk.mp3') } }, undefined, { timeout: LONG });
		await client.close();
		expect(result.isError).toBe(true);
		expect(text(result)).toMatch(/uploading talk\.mp3 to Gemini failed: HTTP 40[01]: API key not valid/);
		expect(`${text(result)}${stderr()}`).not.toContain(bad);
	}, LONG);
});
