// The describe_media handler in process, over a linked pair of in-memory transports, with the fake Gemini.

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerDescribe } from '../src/tool.ts';
import { Fake, type Respond } from './fake.ts';
import { text } from './stdio.ts';

const VIDEO = join(import.meta.dir, 'fixtures', 'talk.mp4');
const saved = { key: process.env.CLAUDINI_GEMINI_API_KEY, model: process.env.CLAUDINI_MODEL };

beforeEach(() => {
	process.env.CLAUDINI_GEMINI_API_KEY = 'AIza-dummy';
	delete process.env.CLAUDINI_MODEL;
});

afterEach(() => {
	for (const [name, value] of [['CLAUDINI_GEMINI_API_KEY', saved.key], ['CLAUDINI_MODEL', saved.model]] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

async function connect(respond?: Respond) {
	const fake = new Fake(respond);
	const keys: string[] = [];
	const server = new McpServer({ name: 'claudini', version: '0.0.0' });
	registerDescribe(server, key => {
		keys.push(key);
		return fake;
	});
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const client = new Client({ name: 'claudini-test', version: '0.0.0' });
	await client.connect(clientSide);
	return { client, fake, keys };
}

test('a call reports progress and returns the Markdown', async () => {
	const { client, fake, keys } = await connect();
	const progress: [number, number | undefined][] = [];
	const result = await client.callTool({ name: 'describe_media', arguments: { path: VIDEO } }, undefined, { onprogress: p => progress.push([p.progress, p.total]) });
	await client.close();
	expect(result.isError).toBeFalsy();
	expect(text(result)).toStartWith('# talk.mp4');
	expect(keys).toEqual(['AIza-dummy']);
	expect(fake.calls[0]!.options).toMatchObject({ model: 'gemini-4-hydrogen', resolution: 'high' });
	expect(progress).toEqual([[1, 2], [2, 2]]);
});

test('a cancelled call reaches Gemini as an aborted signal', async () => {
	const controller = new AbortController();
	let seen: AbortSignal | undefined;
	const { client, fake } = await connect(async (_w, options) => {
		seen = options.signal;
		controller.abort();
		await Bun.sleep(50);
		return { ok: false, reason: 'aborted', usage: { input: 0, output: 0 } };
	});
	await expect(client.callTool({ name: 'describe_media', arguments: { path: VIDEO } }, undefined, { signal: controller.signal })).rejects.toThrow();
	await Bun.sleep(100);
	await client.close();
	expect(seen?.aborted).toBe(true);
	expect(fake.removed).toEqual(['files/fake']);
});

test('a bad model setting is an error result, not a crash', async () => {
	process.env.CLAUDINI_MODEL = 'Bad Model';
	const { client, fake } = await connect();
	const result = await client.callTool({ name: 'describe_media', arguments: { path: VIDEO } });
	await client.close();
	expect(result.isError).toBe(true);
	expect(text(result)).toBe('describe_media failed: the configured model "Bad Model" is not a Gemini model id such as gemini-4-hydrogen');
	expect(fake.uploads).toBe(0);
});
