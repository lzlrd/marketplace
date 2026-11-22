// Claudini's settings, read from its environment on every call. The plugin passes its userConfig
// options in as CLAUDINI_*; an option the user never set can arrive empty or as the unexpanded
// `${user_config.…}` text, so both count as unset and the next source is tried.

export const DEFAULT_MODEL = 'gemini-4-hydrogen';

export interface Config {
	apiKey: string | undefined;
	model: string;
}

function setting(env: Record<string, string | undefined>, name: string): string | undefined {
	const value = env[name]?.trim();
	return value && !value.includes('${') ? value : undefined;
}

export function readConfig(env: Record<string, string | undefined> = process.env): Config {
	const apiKey = setting(env, 'CLAUDINI_GEMINI_API_KEY') ?? setting(env, 'GEMINI_API_KEY') ?? setting(env, 'GOOGLE_API_KEY');
	const model = setting(env, 'CLAUDINI_MODEL') ?? DEFAULT_MODEL;
	// The model name becomes part of the request path, so only a plain model id is let through.
	if (!/^[a-z0-9][a-z0-9.-]*$/.test(model)) {
		throw new Error(`the configured model "${model}" is not a Gemini model id such as ${DEFAULT_MODEL}`);
	}
	return { apiKey, model };
}

export const MISSING_KEY = 'no Gemini API key is set. Enter one with `/plugin configure claudini@lzlrd`, or set CLAUDINI_GEMINI_API_KEY or GEMINI_API_KEY in the environment Claude Code starts from. Keys come from https://aistudio.google.com/apikey';
