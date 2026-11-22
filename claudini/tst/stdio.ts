// Starts the real server over stdio, as Claude Code runs it, with only the environment given.

import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export const root = join(import.meta.dir, '..');

export async function connect(env: Record<string, string> = {}): Promise<{ client: Client; stderr: () => string }> {
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [join(root, 'src', 'index.ts')],
		env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
		cwd: '/',
		stderr: 'pipe',
	});
	let stderr = '';
	transport.stderr?.on('data', chunk => (stderr += String(chunk)));
	const client = new Client({ name: 'claudini-test', version: '0.0.0' });
	await client.connect(transport);
	return { client, stderr: () => stderr };
}

export const text = (result: Awaited<ReturnType<Client['callTool']>>) => (result.content as { type: string; text: string }[]).map(c => c.text).join('\n');
