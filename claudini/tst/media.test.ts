// The fixtures are synthetic: two macOS `say` voices over two title cards rendered with Pillow,
// muxed by FFmpeg. talk.mp4 runs 9.8 s; silent.mp4 is talk.mp4 without its audio; talk.mp3 is its
// audio; cover.mp3 is talk.mp3 with card.png attached as cover art. Other formats are made from
// them here, so this file needs ffmpeg built with libmp3lame and libopus as well as ffprobe.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileBlob, MAX_BYTES, probe, resolvePath, type Media } from '../src/media.ts';

const fixtures = join(import.meta.dir, 'fixtures');
const VIDEO = join(fixtures, 'talk.mp4');
const AUDIO = join(fixtures, 'talk.mp3');
let dir: string;

async function ffmpeg(...args: string[]): Promise<void> {
	const proc = Bun.spawn(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', ...args], { stdout: 'ignore', stderr: 'pipe' });
	if ((await proc.exited) !== 0) throw new Error(await new Response(proc.stderr).text());
}

// The probe hands back an open file; these tests only need what it read.
async function read(path: string): Promise<Omit<Media, 'file'>> {
	const { file, ...media } = await probe(path);
	await file.close();
	return media;
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'claudini-media-'));
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

test('a video with sound', async () => {
	const media = await read(VIDEO);
	expect(media).toMatchObject({ name: 'talk.mp4', kind: 'video', mimeType: 'video/mp4', hasAudio: true, width: 1280, height: 720 });
	expect(media.duration).toBeCloseTo(9.83, 1);
	expect(media.bytes).toBe(Bun.file(VIDEO).size);
});

test('a video with no audio track', async () => {
	expect(await read(join(fixtures, 'silent.mp4'))).toMatchObject({ kind: 'video', mimeType: 'video/mp4', hasAudio: false });
});

test('cover art does not make an audio file a video', async () => {
	expect(await read(AUDIO)).toMatchObject({ kind: 'audio', mimeType: 'audio/mpeg', hasAudio: true });
	expect(await read(join(fixtures, 'cover.mp3'))).toMatchObject({ kind: 'audio', mimeType: 'audio/mpeg', width: undefined });
});

test('each container gets the MIME type Gemini accepted for it', async () => {
	const made: Record<string, () => Promise<void>> = {
		'talk.mov': () => copyFile(VIDEO, join(dir, 'talk.mov')),
		'talk.qt': () => copyFile(VIDEO, join(dir, 'talk.qt')),
		'talk.3gp': () => copyFile(VIDEO, join(dir, 'talk.3gp')),
		'talk.3g2': () => copyFile(VIDEO, join(dir, 'talk.3g2')),
		'talk.mkv': () => ffmpeg('-i', VIDEO, '-c', 'copy', join(dir, 'talk.mkv')),
		'talk.webm': () => ffmpeg('-i', VIDEO, '-c', 'copy', '-f', 'matroska', join(dir, 'talk.webm')),
		'talk.ts': () => ffmpeg('-i', VIDEO, '-c', 'copy', '-f', 'mpegts', join(dir, 'talk.ts')),
		'talk.avi': () => ffmpeg('-i', VIDEO, '-c:v', 'mpeg4', '-c:a', 'libmp3lame', join(dir, 'talk.avi')),
		'talk.flv': () => ffmpeg('-i', VIDEO, '-c', 'copy', '-f', 'flv', join(dir, 'talk.flv')),
		'talk.mpg': () => ffmpeg('-i', VIDEO, '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'vob', join(dir, 'talk.mpg')),
		'talk.wmv': () => ffmpeg('-i', VIDEO, '-c:v', 'wmv2', '-c:a', 'wmav2', join(dir, 'talk.wmv')),
		'talk.m4a': () => ffmpeg('-i', AUDIO, '-c:a', 'aac', join(dir, 'talk.m4a')),
		'talk.wav': () => ffmpeg('-i', AUDIO, join(dir, 'talk.wav')),
		'talk.flac': () => ffmpeg('-i', AUDIO, join(dir, 'talk.flac')),
		'talk.aiff': () => ffmpeg('-i', AUDIO, join(dir, 'talk.aiff')),
		'talk.opus': () => ffmpeg('-i', AUDIO, '-c:a', 'libopus', join(dir, 'talk.opus')),
		'talk.aac': () => ffmpeg('-i', AUDIO, '-c:a', 'aac', '-f', 'adts', join(dir, 'talk.aac')),
		'talk.caf': () => ffmpeg('-i', AUDIO, '-c:a', 'pcm_s16le', '-f', 'caf', join(dir, 'talk.caf')),
	};
	await Promise.all(Object.values(made).map(make => make()));
	const expected: Record<string, string> = {
		'talk.mov': 'video/quicktime',
		'talk.qt': 'video/quicktime',
		'talk.3gp': 'video/3gpp',
		'talk.3g2': 'video/3gpp',
		'talk.mkv': 'video/x-matroska',
		'talk.webm': 'video/webm',
		'talk.ts': 'video/mp2t',
		'talk.avi': 'video/avi',
		'talk.flv': 'video/x-flv',
		'talk.mpg': 'video/mpeg',
		'talk.wmv': 'video/wmv',
		'talk.m4a': 'audio/mp4',
		'talk.wav': 'audio/wav',
		'talk.flac': 'audio/flac',
		'talk.aiff': 'audio/aiff',
		'talk.opus': 'audio/ogg',
		'talk.aac': 'audio/aac',
		'talk.caf': 'audio/x-caf',
	};
	for (const [name, mimeType] of Object.entries(expected)) {
		expect({ name, mimeType: (await read(join(dir, name))).mimeType }).toEqual({ name, mimeType });
	}
});

test('audio alone in a container claudini sends only for video is refused', async () => {
	await ffmpeg('-i', VIDEO, '-vn', '-c:a', 'copy', join(dir, 'aonly.mkv'));
	await expect(read(join(dir, 'aonly.mkv'))).rejects.toThrow('aonly.mkv is audio in the matroska,webm container, which claudini does not send to Gemini for audio');
});

test('files that are not audio or video are refused', async () => {
	await expect(read(join(fixtures, 'note.txt'))).rejects.toThrow('ffprobe could not read note.txt as audio or video');
	await expect(read(join(fixtures, 'card.png'))).rejects.toThrow('card.png is video in the png_pipe container, which claudini does not send to Gemini for video');
	await expect(read(join(fixtures, 'missing.mp4'))).rejects.toThrow('does not exist');
	await expect(read(fixtures)).rejects.toThrow('is not a regular file');
	await expect(read('/dev/zero')).rejects.toThrow('/dev/zero is not a regular file');
});

test('a file ffprobe matches only weakly from its contents is refused', async () => {
	// A 0.1 s MP3 holds only a few frames, so ffprobe identifies it with probe score 25.
	await ffmpeg('-f', 'lavfi', '-i', 'sine=d=1', '-t', '0.1', '-c:a', 'libmp3lame', join(dir, 'weak.mp3'));
	await expect(read(join(dir, 'weak.mp3'))).rejects.toThrow('weak.mp3 is not audio or video that ffprobe recognises from its contents');
});

test('a crashed ffprobe is reported as a crash', async () => {
	const path = process.env.PATH;
	const bin = join(dir, 'crash');
	await mkdir(bin, { recursive: true });
	await writeFile(join(bin, 'ffprobe'), '#!/bin/sh\nkill -SEGV $$\n');
	await chmod(join(bin, 'ffprobe'), 0o755);
	try {
		process.env.PATH = bin;
		await expect(read(VIDEO)).rejects.toThrow('ffprobe crashed (SIGSEGV) reading talk.mp4');
	} finally {
		process.env.PATH = path;
	}
});

test('a FIFO is refused at once rather than waited on', async () => {
	const fifo = join(dir, 'pipe.mp4');
	expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
	await expect(read(fifo)).rejects.toThrow('is not a regular file');
});

test('a file over the Files API limit is refused before any upload', async () => {
	const big = join(dir, 'big.mp4');
	await copyFile(VIDEO, big);
	await truncate(big, MAX_BYTES + 1);
	await expect(read(big)).rejects.toThrow('the Gemini Files API takes at most 2 GB');
});

test('a file name is kept to one line', async () => {
	const odd = join(dir, 'two\nlines.mp4');
	await copyFile(VIDEO, odd);
	expect((await read(odd)).name).toBe('two lines.mp4');
});

test('a cancelled call stops the probe', async () => {
	const controller = new AbortController();
	controller.abort();
	await expect(probe(VIDEO, controller.signal)).rejects.toThrow();
});

test('without ffprobe on an absolute PATH entry the error says how to get it', async () => {
	const path = process.env.PATH;
	const local = join(dir, 'bin');
	await mkdir(local, { recursive: true });
	await writeFile(join(local, 'ffprobe'), '#!/bin/sh\nexit 0\n');
	await chmod(join(local, 'ffprobe'), 0o755);
	const cwd = process.cwd();
	try {
		process.chdir(dir);
		for (const value of ['/nonexistent', 'bin', `./bin:/nonexistent`]) {
			process.env.PATH = value;
			await expect(read(VIDEO)).rejects.toThrow('claudini needs ffprobe');
		}
	} finally {
		process.env.PATH = path;
		process.chdir(cwd);
	}
});

test('the upload reads the file that was probed, even after the path changes', async () => {
	const path = join(dir, 'swap.mp4');
	await copyFile(VIDEO, path);
	const media = await probe(path);
	try {
		await writeFile(join(dir, 'other.bin'), 'not the video');
		await rename(join(dir, 'other.bin'), path);
		const blob = new FileBlob(media);
		expect(blob).toBeInstanceOf(Blob);
		expect(blob.size).toBe(media.bytes);
		expect(Buffer.from(await blob.slice(0, blob.size).arrayBuffer()).equals(Buffer.from(await Bun.file(VIDEO).arrayBuffer()))).toBe(true);
		expect((await blob.slice(100, 200).arrayBuffer()).byteLength).toBe(100);
		expect((await blob.slice(blob.size - 10, blob.size + 50).arrayBuffer()).byteLength).toBe(10);
	} finally {
		await media.file.close();
	}
	// Once the file is closed, or if it shrinks, a slice fails rather than send other bytes.
	expect(() => new FileBlob(media).slice(0, 10)).toThrow('the file was closed before its upload finished');
	const shrinking = join(dir, 'shrink.mp4');
	await copyFile(VIDEO, shrinking);
	const probed = await probe(shrinking);
	try {
		await truncate(shrinking, 1000);
		expect(() => new FileBlob(probed).slice(0, probed.bytes)).toThrow('the file changed size during the upload (read 1000');
	} finally {
		await probed.file.close();
	}
});

test('a path resolves against the home directory or the project root only', () => {
	expect(resolvePath('/a/b.mp4', undefined)).toBe('/a/b.mp4');
	expect(resolvePath('~/a.mp4', '/proj')).toBe(join(homedir(), 'a.mp4'));
	expect(resolvePath('clips/b.mp4', '/proj')).toBe('/proj/clips/b.mp4');
	expect(() => resolvePath('b.mp4', '')).toThrow('CLAUDE_PROJECT_DIR is not set');
	expect(() => resolvePath('b.mp4', 'proj')).toThrow('not absolute');
});
