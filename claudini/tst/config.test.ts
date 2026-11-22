import { expect, test } from 'bun:test';
import { DEFAULT_MODEL, readConfig } from '../src/config.ts';

test('the plugin option wins, then GEMINI_API_KEY, then GOOGLE_API_KEY', () => {
	expect(readConfig({ CLAUDINI_GEMINI_API_KEY: 'a', GEMINI_API_KEY: 'b', GOOGLE_API_KEY: 'c' }).apiKey).toBe('a');
	expect(readConfig({ GEMINI_API_KEY: 'b', GOOGLE_API_KEY: 'c' }).apiKey).toBe('b');
	expect(readConfig({ GOOGLE_API_KEY: 'c' }).apiKey).toBe('c');
	expect(readConfig({}).apiKey).toBeUndefined();
});

test('an empty or unexpanded option counts as unset', () => {
	expect(readConfig({ CLAUDINI_GEMINI_API_KEY: '', GEMINI_API_KEY: 'b' }).apiKey).toBe('b');
	expect(readConfig({ CLAUDINI_GEMINI_API_KEY: '  ', GEMINI_API_KEY: 'b' }).apiKey).toBe('b');
	expect(readConfig({ CLAUDINI_GEMINI_API_KEY: '${user_config.gemini_api_key}' }).apiKey).toBeUndefined();
	expect(readConfig({ CLAUDINI_MODEL: '${user_config.model}' }).model).toBe(DEFAULT_MODEL);
});

test('the model defaults to gemini-4-hydrogen and must be a plain model id', () => {
	expect(readConfig({}).model).toBe('gemini-4-hydrogen');
	expect(readConfig({ CLAUDINI_MODEL: 'gemini-3.5-flash-lite' }).model).toBe('gemini-3.5-flash-lite');
	for (const model of ['../files/x', 'models/gemini', 'Gemini', 'a b', 'x?key=1']) {
		expect(() => readConfig({ CLAUDINI_MODEL: model })).toThrow('is not a Gemini model id');
	}
});
