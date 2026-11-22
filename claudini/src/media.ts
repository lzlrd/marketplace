// What a local file is, as ffprobe reads it from its bytes, and the MIME type Gemini is told.

// The file is opened once, and both ffprobe and the upload read that open file, so what is
// uploaded is what was probed even if the path is changed in between. It is opened without
// blocking, so a FIFO is refused rather than waited on, and the caller closes it when done.

import { constants, readSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, extname, isAbsolute, resolve } from 'node:path';

// The Gemini Files API takes at most 2 GB per file.
export const MAX_BYTES = 2 * 1024 ** 3;
// At or below AVPROBE_SCORE_RETRY, ffprobe is guessing, usually from the extension alone.
const MIN_PROBE_SCORE = 26;
const PROBE_TIMEOUT_MS = 60_000;

export interface Media {
	path: string;
	name: string;
	kind: 'video' | 'audio';
	mimeType: string;
	format: string;
	duration: number;
	bytes: number;
	hasAudio: boolean;
	width?: number;
	height?: number;
	file: FileHandle;
}

// Turns the path argument into an absolute path. A leading ~ is the home directory. A relative
// path resolves against the project root Claude Code passes in CLAUDE_PROJECT_DIR, never against
// the server's working directory, which the plugin's launch command sets to the plugin's own
// install directory.
export function resolvePath(value: string, projectDir: string | undefined = process.env.CLAUDE_PROJECT_DIR): string {
	if (value === '~' || value.startsWith('~/')) return homedir() + value.slice(1);
	if (isAbsolute(value)) return value;
	if (!projectDir || !isAbsolute(projectDir)) {
		throw new Error(`path "${value}" is relative and CLAUDE_PROJECT_DIR is ${projectDir ? `not absolute (${projectDir})` : 'not set'}; pass an absolute path`);
	}
	return resolve(projectDir, value);
}

// Gemini accepted each of these in a live check on 2026-11-21. ffprobe names a container by
// its demuxer, so one name can cover several file types. Some are sent only for video, and Ogg
// only for audio, since those are the forms that were checked.
function mimeType(format: string, video: boolean, ext: string): string | undefined {
	switch (format.split(',')[0]) {
		case 'mov':
			if (!video) return 'audio/mp4';
			if (ext === '.mov' || ext === '.qt') return 'video/quicktime';
			if (ext === '.3gp' || ext === '.3g2') return 'video/3gpp';
			return 'video/mp4';
		case 'matroska':
			if (!video) return undefined;
			return ext === '.webm' ? 'video/webm' : 'video/x-matroska';
		case 'avi': return video ? 'video/avi' : undefined;
		case 'flv': return video ? 'video/x-flv' : undefined;
		case 'mpeg': return video ? 'video/mpeg' : undefined;
		case 'mpegts': return video ? 'video/mp2t' : undefined;
		case 'asf': return video ? 'video/wmv' : undefined;
		case 'mp3': return 'audio/mpeg';
		case 'wav': return 'audio/wav';
		case 'aiff': return 'audio/aiff';
		case 'aac': return 'audio/aac';
		case 'ogg': return video ? undefined : 'audio/ogg';
		case 'flac': return 'audio/flac';
		case 'caf': return 'audio/x-caf';
		default: return undefined;
	}
}

interface Probe {
	format?: { format_name?: string; duration?: string; probe_score?: number };
	streams?: { codec_type?: string; width?: number; height?: number; disposition?: { attached_pic?: number } }[];
}

// Only absolute PATH entries are searched, so a relative one cannot pick up an ffprobe from
// whatever the working directory is.
function findFfprobe(): string | null {
	const path = (process.env.PATH ?? '').split(delimiter).filter(entry => isAbsolute(entry)).join(delimiter);
	return Bun.which('ffprobe', { PATH: path });
}

async function ffprobe(file: FileHandle, name: string, signal?: AbortSignal): Promise<Probe> {
	const bin = findFfprobe();
	if (!bin) throw new Error('claudini needs ffprobe, part of FFmpeg, on PATH (for example `brew install ffmpeg`)');
	// ffprobe reads the open file as its fd 3, with no environment, and only through the file
	// protocol, so a playlist or concat file cannot send it to the network.
	const started = performance.now();
	const proc = Bun.spawn([bin, '-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', '/dev/fd/3'], {
		stdio: ['ignore', 'pipe', 'pipe', file.fd],
		env: {},
		signal,
		timeout: PROBE_TIMEOUT_MS,
		killSignal: 'SIGKILL',
	});
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	signal?.throwIfAborted();
	if (proc.signalCode) {
		if (performance.now() - started >= PROBE_TIMEOUT_MS) throw new Error(`ffprobe gave up reading ${name} after ${PROBE_TIMEOUT_MS / 1000} seconds`);
		throw new Error(`ffprobe crashed (${proc.signalCode}) reading ${name}`);
	}
	if (code !== 0) throw new Error(`ffprobe could not read ${name} as audio or video: ${err.trim().split('\n').at(-1)?.replace('/dev/fd/3: ', '') || `exit ${code}`}`);
	return JSON.parse(out) as Probe;
}

async function inspect(path: string, name: string, file: FileHandle, signal?: AbortSignal): Promise<Media> {
	const info = await file.stat();
	if (!info.isFile()) throw new Error(`${path} is not a regular file`);
	const result = await ffprobe(file, name, signal);
	const score = result.format?.probe_score ?? 0;
	const format = score >= MIN_PROBE_SCORE ? (result.format?.format_name ?? 'unknown') : 'unknown';
	const streams = result.streams ?? [];
	// Cover art in an audio file is a one-frame video stream marked as an attached picture.
	const video = streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
	const hasAudio = streams.some(s => s.codec_type === 'audio');
	const convert = 'Convert it first, for example `ffmpeg -i in -c:v libx264 -c:a aac out.mp4` for video or `ffmpeg -i in -vn -c:a aac out.m4a` for audio';
	if (format === 'unknown' || !(video || hasAudio)) {
		throw new Error(`${name} is not audio or video that ffprobe recognises from its contents. ${convert}`);
	}
	const mime = mimeType(format, Boolean(video), extname(path).toLowerCase());
	if (!mime) throw new Error(`${name} is ${video ? 'video' : 'audio'} in the ${format} container, which claudini does not send to Gemini for ${video ? 'video' : 'audio'}. ${convert}`);
	const duration = Number(result.format?.duration);
	if (!Number.isFinite(duration) || duration <= 0) throw new Error(`ffprobe found no duration in ${name}`);
	if (info.size > MAX_BYTES) {
		throw new Error(`${name} is ${(info.size / 1024 ** 3).toFixed(2)} GB and the Gemini Files API takes at most 2 GB. Make a smaller copy first, for example \`ffmpeg -i in -vf scale=-2:720 -c:v libx264 -crf 28 -c:a aac -b:a 96k out.mp4\``);
	}
	return { path, name, kind: video ? 'video' : 'audio', mimeType: mime, format, duration, bytes: info.size, hasAudio, width: video?.width, height: video?.height, file };
}

// Opens and probes the file. On success the caller owns media.file and must close it.
export async function probe(path: string, signal?: AbortSignal): Promise<Media> {
	// The name is shown in the result's heading and in messages, so it is kept to one line.
	const name = basename(path).replace(/\s+/g, ' ').trim();
	let file: FileHandle;
	try {
		file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') throw new Error(`${path} does not exist`);
		if (code === 'EISDIR') throw new Error(`${path} is not a regular file`);
		throw new Error(`${path} could not be opened (${code ?? String(err)})`);
	}
	try {
		return await inspect(path, name, file, signal);
	} catch (err) {
		await file.close();
		throw err;
	}
}

// The open file as a Blob for the upload. Each slice is a positional read of the open file, so
// at most one upload chunk is in memory, and a change to the path after probing is never read. A
// slice of a file that has been closed, or has shrunk, fails rather than send other bytes.
export class FileBlob extends Blob {
	readonly #file: FileHandle;
	readonly #size: number;

	constructor(media: Pick<Media, 'file' | 'bytes'>) {
		super([]);
		this.#file = media.file;
		this.#size = media.bytes;
	}

	override get size(): number {
		return this.#size;
	}

	override get type(): string {
		return '';
	}

	override slice(start = 0, end = this.#size): Blob {
		const from = Math.max(0, start);
		const length = Math.max(0, Math.min(end, this.#size) - from);
		if (this.#file.fd === -1) throw new Error('the file was closed before its upload finished');
		const buffer = Buffer.alloc(length);
		const read = length ? readSync(this.#file.fd, buffer, 0, length, from) : 0;
		if (read !== length) throw new Error(`the file changed size during the upload (read ${read} of ${length} bytes at ${from})`);
		return new Blob([buffer]);
	}
}
