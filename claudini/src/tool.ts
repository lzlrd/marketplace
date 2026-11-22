// The describe_media tool: its schema, and the handler that wires the real Gemini client in.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MISSING_KEY, readConfig } from './config.ts';
import { describeMedia } from './describe.ts';
import { GeminiApi, type Gemini } from './gemini.ts';

const DESCRIPTION = [
	'Read a local video or audio file with Google Gemini and get back the text in it and a description of it: a verbatim, timestamped transcript with speaker labels, the on-screen text (slides, captions, UI, code) with the time it appears, a scene-by-scene timeline and a summary.',
	'Use it whenever you need to know what is said or shown in a video or audio file, since you cannot watch or hear one yourself.',
	'The file is uploaded to the Gemini Files API under the user\'s API key and deleted when the call ends.',
	'Long files are described in 20-minute windows; pass start and end to describe only part of a file.',
	'Accepts, up to 2 GB, video in MP4, MOV, 3GP, WebM, MKV, AVI, FLV, MPEG, MPEG-TS or WMV, and audio in M4A, MP3, WAV, AIFF, AAC, Ogg/Opus, FLAC or CAF, as FFmpeg reads them from their contents.',
].join(' ');

// gemini is for the tests, which stand in for Gemini without the network.
export function registerDescribe(server: McpServer, gemini: (apiKey: string) => Gemini = apiKey => new GeminiApi(apiKey)): void {
	server.registerTool(
		'describe_media',
		{
			title: 'Describe a video or audio file',
			description: DESCRIPTION,
			inputSchema: {
				path: z.string().min(1).describe('Absolute path of a local video or audio file. A path starting with ~/ is in the home directory; any other relative path resolves against the project root in CLAUDE_PROJECT_DIR.'),
				focus: z.string().max(4000).optional().describe('A question or instruction about the file, answered in its own section with times, for example "What error message appears, and when?". The transcript, on-screen text, timeline and summary are returned either way.'),
				start: z.string().optional().describe('Where to start, as seconds ("90") or [H:]MM:SS ("1:30"). Default: the beginning.'),
				end: z.string().optional().describe('Where to stop, in the same form as start. Default: the end.'),
				resolution: z.enum(['low', 'medium', 'high']).default('high').describe('How sharply Gemini sees each frame of a video. "high" (default) reads small on-screen text best and costs about three times the input tokens of "low" (roughly 300 against 100 tokens per second). Use "low" for long videos where only speech and broad action matter. Ignored for audio.'),
			},
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		},
		async (args, extra) => {
			const token = extra._meta?.progressToken;
			const progress = token === undefined
				? undefined
				: (done: number, total: number, message: string) => {
					extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: done, total, message } }).catch(() => {});
				};
			try {
				const config = readConfig();
				if (!config.apiKey) throw new Error(MISSING_KEY);
				const text = await describeMedia(args, { gemini: gemini(config.apiKey), model: config.model, signal: extra.signal, progress });
				return { content: [{ type: 'text' as const, text }] };
			} catch (err) {
				return { content: [{ type: 'text' as const, text: `describe_media failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
			}
		},
	);
}
