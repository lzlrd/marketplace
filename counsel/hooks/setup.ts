// Choosing the reviewer: the saved pick, and the dialogs that make it.

import type { CommandRunResult, EngineInterface } from 'claude-code';
import { isCodexSignedOut, listModels, type Provider } from './reviewers.ts';

type Pick = { reviewer: string; efforts?: readonly string[]; over: string };

const CHOICES: Record<string, string> = { Claude: 'claude', Codex: 'codex', Antigravity: 'agy', 'No reviewer': 'off' };
const MORE = 'More models';
const NOTES = {
	session: "It reads the session's prompt cache, so it is the cheapest reviewer.",
	claude: 'Each ask pays the full input price for the conversation.',
	codex: 'Each ask sends the conversation, with the files and command output in it, to OpenAI under your Codex sign-in.',
	agy: 'Each ask sends the conversation, with the files and command output in it, to Google under your Antigravity sign-in.',
};

// A pick holds until the `model` setting changes, so whichever was set last wins.
export async function chosen($: EngineInterface, setting: string): Promise<{ reviewer: string; efforts?: readonly string[]; isPicked: boolean }> {
	const pick = (await $.store.get('pick')) as Pick | undefined;
	return pick?.over === setting ? { ...pick, isPicked: true } : { reviewer: setting, isPicked: false };
}

export async function isOff($: EngineInterface): Promise<boolean> {
	return (await $.store.get('isOff')) === true;
}

// No answer means the dialog was dismissed, or that there is nobody to ask, as in `claude -p`.
async function ask($: EngineInterface, question: string, header: string, options: readonly string[]): Promise<string | undefined> {
	return $.ui.ask(question, { header, options }).catch(() => undefined);
}

// A dialog holds four options, so a longer list goes in pages of three.
async function askModel($: EngineInterface, shown: readonly string[]): Promise<string | undefined> {
	for (let at = 0; ; at = at + 3 < shown.length ? at + 3 : 0) {
		const answer = await ask($, 'Which model should review?', 'Model', [...shown.slice(at, at + 3), MORE]);
		if (answer !== MORE) return answer;
	}
}

// `typed` is a provider, a model, `on`, `off`, or nothing for both dialogs. Undefined when there is no answer.
export async function setUp($: EngineInterface, typed: string, setting: string): Promise<CommandRunResult | undefined> {
	const answer = typed || (await ask($, "Who should review Claude's work?", 'Reviewer', Object.keys(CHOICES)));
	if (!answer) return undefined;
	const name = CHOICES[answer] ?? answer.toLowerCase();
	if (name === 'on' || name === 'off') {
		await $.store.set('isOff', name === 'off');
		const note = name === 'off' ? 'Set the Counsel section of your instructions aside and leave mcp__counsel__ask alone until they switch it on again.' : 'mcp__counsel__ask answers again.';
		return { text: `Counsel is ${name}.`, context: [`The user switched Counsel ${name}. ${note}`] };
	}

	const [, provider, rest] = /^(claude|codex|agy)(?:[/\s]+(.+))?$/.exec(name) ?? [, 'claude', name];
	const models = await listModels($, provider as Provider);
	const id = rest ?? (await askModel($, models.filter(({ isShown }) => isShown).map(model => model.id)));
	const options = models.map(model => model.id).join(', ');
	const usage = '/counsel <claude | codex | agy> lists one provider\'s models; /counsel ask <question> asks for a review.';
	if (!id) return { text: `No reviewer was picked. Models for /counsel ${provider}/<model>: ${options}.` };
	const model = models.find(model => model.id === id);
	if (!model) return { text: `"${id}" can't be used as Counsel's reviewer. Options: ${options}. ${usage}` };

	const reviewer = provider === 'claude' ? id : `${provider}/${id}`;
	await $.store.set('pick', { reviewer, efforts: model.efforts, over: setting } satisfies Pick);
	await $.store.set('isOff', false);
	const warning = provider === 'codex' && (await isCodexSignedOut($)) ? ' Codex says it is not signed in: run codex login.' : '';
	return { text: `Counsel set to ${reviewer}. ${NOTES[id === 'session' ? 'session' : (provider as Provider)]} Counsel is on.${warning}` };
}
