// The models that can review, and how the ones outside Claude Code are asked: through the Codex and Antigravity programs, under the person's own sign-in.

import type { EngineInterface, ModelUsage } from 'claude-code';

export type Provider = 'claude' | 'codex' | 'agy';
// One that is not shown in the dialog can still be typed.
export type Model = { id: string; efforts?: readonly string[]; isShown: boolean };
type Run = { argv: readonly string[]; seconds: number; input?: string; env?: Record<string, string> };
type Review = { program: string; model: string; effort?: string; system: string; prompt: string; seconds: number };

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
// The strongest first; a line not listed here is newer than this list, so it leads.
const LINES = ['mythos', 'fable', 'opus', 'sonnet', 'haiku'];
const INSTALL: Record<string, string> = {
	codex: 'npm install -g @openai/codex, then codex login',
	agy: 'https://antigravity.google/docs/cli',
};
// Antigravity cuts a message at 192,000 bytes and still reports success.
const MAX_PART_BYTES = 180_000;

// The model's highest level that is no higher than the one asked for, or else its lowest.
export function nearest(effort: string, efforts: readonly string[] = LEVELS): string | undefined {
	const known = LEVELS.filter(level => efforts.includes(level));
	return known.filter(level => LEVELS.indexOf(level) <= LEVELS.indexOf(effort)).at(-1) ?? known[0];
}

function lastLine(text: string): string {
	return text.trim().split('\n').at(-1)!.replace(/^error: /i, '');
}

function events(stdout: string): any[] {
	return stdout.split('\n').flatMap(line => {
		try {
			return [JSON.parse(line)];
		} catch {
			return [];
		}
	});
}

// Read piece by piece, because leaving the loop is what stops the program on Esc or a timeout.
async function run($: EngineInterface, { argv, seconds, input, env }: Run) {
	const program = argv[0]!;
	if (await $.settings.read({ key: 'availableModels' })) throw new Error('`availableModels` limits this Claude Code to certain models, so only those can review');
	const output = { stdout: '', stderr: '' };
	let isLate = false;
	const child = $.process.spawn({ argv, input, env, cwd: `${$.plugin.root}/reviewer` });
	const timer = $.clock.after(seconds * 1000, () => {
		isLate = true;
		void child.return({ code: null, signal: null });
	});
	try {
		for await (const { stream, text } of child) output[stream] += text;
		if (isLate) throw new Error(`no answer within ${seconds} s`);
		return { ...output, code: (await child.result).code };
	} catch (error) {
		if (String(error).includes('ENOENT')) throw new Error(`${program} is not installed, or not on the PATH Claude Code runs with (${INSTALL[program]})`);
		throw error;
	} finally {
		timer.cancel();
	}
}

async function claudeModels($: EngineInterface): Promise<Model[]> {
	const row = (await $.config.list()).find(({ key }) => key === 'model') as { options?: readonly string[] } | undefined;
	const aliases = (row?.options ?? []).filter(name => /^[a-z]+$/.test(name) && !['default', 'best', 'opusplan'].includes(name));
	// Only a session signed in to Anthropic can list models; any other gets the aliases.
	const pass = await $.session.authorize().catch(() => null);
	const reply = pass && (await $.http.fetch('https://api.anthropic.com/v1/models?limit=1000', { auth: pass.handle, headers: { 'anthropic-version': '2023-06-01' } }).catch(() => null));
	const listed: { id: string; line: string }[] = reply?.ok ? JSON.parse(reply.text).data : [];
	const lines = new Set<string>();
	const models = listed.map(({ id, line }) => ({ id, line, isShown: !lines.has(line) && !!lines.add(line) }));
	models.sort((a, b) => LINES.indexOf(a.line) - LINES.indexOf(b.line));
	return [{ id: 'session', isShown: true }, ...models, ...aliases.map(id => ({ id, isShown: !models.length }))];
}

async function codexModels($: EngineInterface): Promise<Model[]> {
	const { stdout, stderr } = await run($, { argv: ['codex', 'debug', 'models'], seconds: 30 });
	const listed: any[] = events(stdout)[0]?.models ?? [];
	if (!listed.length) throw new Error(`Codex listed no models: ${lastLine(stderr)}`);
	return listed
		.filter(({ visibility }) => visibility === 'list')
		.sort((a, b) => a.priority - b.priority)
		.map(({ slug, supported_reasoning_levels }) => ({ id: slug, efforts: (supported_reasoning_levels ?? []).map((level: any) => level.effort), isShown: true }));
}

// Each line is `<model>-<effort>`, a tab and a label, so a model's lines are gathered into one entry.
async function agyModels($: EngineInterface): Promise<Model[]> {
	const { stdout, stderr } = await run($, { argv: ['agy', 'models'], seconds: 30 });
	const efforts = new Map<string, string[]>();
	for (const [, id, effort] of stdout.matchAll(/^(\S+?)(?:-(low|medium|high|xhigh|max))?\t/gm)) {
		efforts.set(id!, [...(efforts.get(id!) ?? []), ...(effort ? [effort] : [])]);
	}
	if (!efforts.size) throw new Error(`Antigravity listed no models: ${lastLine(stderr)}`);
	return [...efforts].map(([id, levels]) => ({ id, efforts: levels, isShown: true }));
}

export function listModels($: EngineInterface, provider: Provider): Promise<Model[]> {
	if (provider === 'codex') return codexModels($);
	return provider === 'agy' ? agyModels($) : claudeModels($);
}

// Codex lists models whether or not it is signed in, so that is a check of its own.
export async function isCodexSignedOut($: EngineInterface): Promise<boolean> {
	return (await run($, { argv: ['codex', 'login', 'status'], seconds: 30 })).code !== 0;
}

async function askCodex($: EngineInterface, { model, effort, system, prompt, seconds }: Review) {
	const off = ['shell_tool', 'view_image', 'hooks', 'plugins', 'apps', 'image_generation', 'goals'];
	const config = {
		approval_policy: 'never',
		project_doc_max_bytes: 0,
		'skills.include_instructions': false,
		include_environment_context: false,
		include_permissions_instructions: false,
		include_collaboration_mode_instructions: false,
		'history.persistence': 'none',
		instructions: system,
	};
	const argv = [
		...['codex', 'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--no-subagents'],
		...['--sandbox', 'read-only', '--web-search', 'disabled', '--color', 'never', '--model', model],
		...(effort ? ['--effort', effort] : []),
		...off.flatMap(name => ['--disable', name]),
		...Object.entries(config).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]),
		'-',
	];
	// With no environment to act in, Codex answers any file or shell call with an error.
	const { stdout, stderr } = await run($, { argv, input: prompt, seconds, env: { CODEX_EXEC_SERVER_URL: 'none' } });
	const all = events(stdout);
	const text = all.findLast(event => event.type === 'item.completed' && event.item?.type === 'agent_message')?.item.text;
	const usage = all.find(event => event.type === 'turn.completed')?.usage;
	if (!text || !usage) throw new Error(all.find(event => event.type === 'turn.failed')?.error?.message ?? (lastLine(stderr) || 'empty reply'));
	const cached = usage.cached_input_tokens ?? 0;
	return { text, usage: { input_tokens: usage.input_tokens - cached, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: usage.output_tokens } };
}

export function parts(text: string, maxBytes = MAX_PART_BYTES): string[] {
	const found: string[] = [];
	const bytes = new TextEncoder().encode(text);
	for (let start = 0, end; start < bytes.length; start = end) {
		end = Math.min(start + maxBytes, bytes.length);
		// A byte of the form 10xxxxxx continues a character, so the cut moves back to where that character starts.
		while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
		found.push(new TextDecoder().decode(bytes.subarray(start, end)));
	}
	return found;
}

async function askAgy($: EngineInterface, { model, effort, system, prompt, seconds }: Review) {
	const all = parts(`${system}\n\n${prompt}`);
	const messages = all.map((part, i) => {
		const isLast = i === all.length - 1;
		const note = all.length > 1 ? `Part ${i + 1} of ${all.length} of one long message.${isLast ? '' : ' More follows. Reply with OK and nothing else.'}\n\n` : '';
		return JSON.stringify({ event: 'user', message: { content: note + part } });
	});
	// The script gives agy a profile folder of its own, which keeps the person's MCP servers, rules and history out of the review, and the review out of their history.
	const argv = [
		...['sh', 'agy.sh', '--agent', 'counsel-reviewer', '--disable-slash-commands', '--model', model],
		...(effort ? ['--effort', effort] : []),
		...['--settings', JSON.stringify({ agentMode: '', permissions: { deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] } })],
		...['--input-format', 'stream-json', '--output-format', 'stream-json'],
	];
	const { stdout, stderr } = await run($, { argv, input: `${messages.join('\n')}\n`, seconds, env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } });
	const result = events(stdout).findLast(event => event.event === 'result')?.result;
	// It also reports success for a run it stopped early, so the turns are counted.
	const isWhole = result?.status === 'SUCCESS' && !result.finished_reason && result.num_turns === all.length && result.response?.trim();
	if (!isWhole) throw new Error(result?.error || result?.finished_reason || lastLine(stderr) || 'empty reply');
	const { input_tokens, cache_read_tokens = 0, output_tokens } = result.usage;
	return { text: result.response as string, usage: { input_tokens, cache_read_input_tokens: cache_read_tokens, cache_creation_input_tokens: 0, output_tokens } };
}

export async function askOutside($: EngineInterface, review: Review): Promise<{ isAnswered: true; text: string; usage: ModelUsage }> {
	return { isAnswered: true, ...(await (review.program === 'codex' ? askCodex($, review) : askAgy($, review))) };
}
