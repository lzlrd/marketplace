// The real server over stdio, with no network needed.

import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect, root, text } from './stdio.ts';

const fixtures = join(import.meta.dir, 'fixtures');

test('the server offers exactly describe_media', async () => {
	const { client } = await connect();
	const { tools } = await client.listTools();
	await client.close();
	expect(tools.map(t => t.name)).toEqual(['describe_media']);
	const tool = tools[0]!;
	expect(tool.description).toContain('uploaded to the Gemini Files API');
	expect(tool.inputSchema.required).toEqual(['path']);
	expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(['path', 'focus', 'start', 'end', 'resolution']);
	expect((tool.inputSchema.properties as Record<string, { enum?: string[]; default?: string }>).resolution).toMatchObject({ enum: ['low', 'medium', 'high'], default: 'high' });
	expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
});

test('every copy of the version is the same', async () => {
	const { client } = await connect();
	const reported = client.getServerVersion()?.version;
	await client.close();
	const read = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8')) as { version: string };
	const plugin = read('.claude-plugin/plugin.json').version;
	expect(plugin).toMatch(/^\d+\.\d+\.\d+$/);
	expect(read('package.json').version).toBe(plugin);
	expect(reported).toBe(plugin);
});

test('the plugin passes its key option to the server, and only through env', () => {
	const manifest = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
	expect(manifest.userConfig.gemini_api_key).toMatchObject({ type: 'string', sensitive: true, required: true });
	const server = manifest.mcpServers.claudini;
	expect(server.env).toEqual({ CLAUDINI_GEMINI_API_KEY: '${user_config.gemini_api_key}' });
	expect(JSON.stringify([server.command, server.args])).not.toContain('user_config');
});

test('with no key the call fails and says how to set one', async () => {
	const { client } = await connect({ CLAUDINI_GEMINI_API_KEY: '${user_config.gemini_api_key}' });
	const result = await client.callTool({ name: 'describe_media', arguments: { path: join(fixtures, 'talk.mp4') } });
	await client.close();
	expect(result.isError).toBe(true);
	expect(text(result)).toStartWith('describe_media failed: no Gemini API key is set. Enter one with `/plugin configure claudini@lzlrd`');
});

test('a file that is not media is refused before anything reaches Gemini', async () => {
	const { client, stderr } = await connect({ CLAUDINI_GEMINI_API_KEY: 'AIza-not-a-real-key' });
	const result = await client.callTool({ name: 'describe_media', arguments: { path: join(fixtures, 'note.txt') } });
	const relative = await client.callTool({ name: 'describe_media', arguments: { path: 'talk.mp4' } });
	const range = await client.callTool({ name: 'describe_media', arguments: { path: join(fixtures, 'talk.mp4'), start: '1:00' } });
	await client.close();
	expect(result.isError).toBe(true);
	expect(text(result)).toContain('could not read note.txt as audio or video');
	expect(text(relative)).toContain('CLAUDE_PROJECT_DIR is not set');
	expect(text(range)).toContain('start 1:00 is at or past the end of talk.mp4');
	expect(stderr()).not.toContain('AIza-not-a-real-key');
});

test('arguments are checked against the schema', async () => {
	const { client } = await connect();
	const result = await client.callTool({ name: 'describe_media', arguments: { path: join(fixtures, 'talk.mp4'), resolution: 'ultra' } });
	await client.close();
	expect(result.isError).toBe(true);
	expect(text(result)).toContain('resolution');
});
