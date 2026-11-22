// render() on synthetic answers, for files longer than the fixtures.

import { expect, test } from 'bun:test';
import type { Answer } from '../src/gemini.ts';
import type { Media } from '../src/media.ts';
import { render, type Part } from '../src/render.ts';

const media = (duration: number, kind: 'video' | 'audio' = 'video') => ({ name: 'long.mp4', kind, hasAudio: true, duration, width: 1920, height: 1080 }) as Media;

function answer(partial: Partial<Answer>): Answer {
	return { language: 'en', summary: 's', answer: '', timeline: [], transcript: [], on_screen_text: [], ...partial };
}

const say = (start: string, end: string, text: string) => ({ start, end, speaker: 'Speaker 1', text });

// Two 20-minute windows with 30-second overlaps, as describeMedia makes them.
const W1 = { window: { start: 0, end: 1200 }, clip: { start: 0, end: 1230 } };
const W2 = { window: { start: 1200, end: 2400 }, clip: { start: 1170, end: 2400 } };

function draw(parts: Part[], duration = 2400, focus?: string) {
	return render({ media: media(duration), whole: { start: 0, end: duration }, parts, usage: { input: 1, output: 1 }, model: 'm', resolution: 'high', focus });
}

test('a sentence across a boundary is kept whole, from the window that heard all of it', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:58', '20:30', 'alpha beta')] }) },
		{ ...W2, answer: answer({ transcript: [say('19:58', '20:45', 'alpha beta gamma delta')] }) },
	]);
	expect(text).toContain('- 19:58-20:45 Speaker 1: alpha beta gamma delta');
	expect(text).not.toContain(': alpha beta\n');
});

test('next to a gap a window keeps what its clip heard of the gap', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('20:10', '20:15', 'into the gap')], on_screen_text: [{ at: '20:20', text: 'LATE SLIDE' }] }) },
		{ window: W2.window, reason: 'HTTP 503: overloaded' },
	]);
	expect(text).toContain('- 20:10-20:15 Speaker 1: into the gap');
	expect(text).toContain('- 20:20 LATE SLIDE');
	expect(text).toContain('- 20:00-40:00 was not described: HTTP 503: overloaded. Ask again with start 20:00 and end 40:00.');
});

test('one line timed on opposite sides of a boundary by the two windows is kept once', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('20:01', '20:01', 'Same words.')], on_screen_text: [{ at: '20:01', text: 'TITLE' }] }) },
		{ ...W2, answer: answer({ transcript: [say('19:59', '19:59', 'same words')], on_screen_text: [{ at: '19:59', text: 'Title' }] }) },
	]);
	expect(text.match(/same words/gi)).toHaveLength(1);
	expect(text).toContain('- 20:01-20:01 Speaker 1: Same words.');
	expect(text.match(/title/gi)).toHaveLength(1);
});

test('different lines near a boundary are all kept, in time order', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:59', '19:59', 'Yes.')] }) },
		{ ...W2, answer: answer({ transcript: [say('19:59', '19:59', 'Yes.'), say('20:00', '20:01', 'Yes, exactly.')] }) },
	]);
	expect(text).toContain('- 19:59-19:59 Speaker 1: Yes.\n- 20:00-20:01 Speaker 1: Yes, exactly.');
	expect(text.match(/Yes\.\n/g)).toHaveLength(1);
});

test('a short line is not taken for a longer one that shares a word with it', () => {
	// The window before heard both lines and kept only the first; the window after heard the second.
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:59', '19:59', 'Yes.'), say('20:00', '20:01', 'Yes, exactly.')] }) },
		{ ...W2, answer: answer({ transcript: [say('20:00', '20:01', 'Yes, exactly.')] }) },
	]);
	expect(text).toContain('- 19:59-19:59 Speaker 1: Yes.\n- 20:00-20:01 Speaker 1: Yes, exactly.');
});

test('two transcriptions of one sentence that differ by a word are kept once, from the window its start falls in', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:59', '20:04', 'Hello from the Claude init test, the secret word is pineapple.')] }) },
		{ ...W2, answer: answer({ transcript: [say('20:00', '20:05', 'Hello from the claudini test, the secret word is pineapple.')] }) },
	]);
	expect(text.match(/pineapple/g)).toHaveLength(1);
	expect(text).toContain('- 19:59-20:04 Speaker 1: Hello from the Claude init test');
});

test('what the overlap repeats inside the other window is kept once', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:00', '19:05', 'early'), say('19:41', '19:45', 'heard twice too'), say('20:20', '20:25', 'heard twice')], timeline: [{ start: '20:15', end: '20:30', description: 'scene twice' }] }) },
		{ ...W2, answer: answer({ transcript: [say('19:40', '19:45', 'heard twice too'), say('20:20', '20:25', 'heard twice')], timeline: [{ start: '20:15', end: '20:30', description: 'scene twice' }] }) },
	]);
	expect(text.match(/heard twice\n/g)).toHaveLength(1);
	expect(text.match(/heard twice too/g)).toHaveLength(1);
	expect(text).toContain('- 19:41-19:45 Speaker 1: heard twice too');
	expect(text.match(/scene twice/g)).toHaveLength(1);
	expect(text).toContain('early');
});

test('times in file time are not moved when a clip starts on a fractional second', () => {
	const text = render({
		media: media(40),
		whole: { start: 10.6, end: 30 },
		parts: [{ window: { start: 10.6, end: 30 }, clip: { start: 10.6, end: 30 }, answer: answer({ transcript: [say('00:10', '00:15', 'from the start')] }) }],
		usage: { input: 1, output: 1 },
		model: 'm',
		resolution: 'high',
	});
	expect(text).toContain('- 00:10-00:15 Speaker 1: from the start');
});

test('an hour-long file prints H:MM:SS, drops und, and says when no window answered the focus', () => {
	const whole = { start: 0, end: 4000 };
	const text = render({
		media: media(4000),
		whole,
		parts: [{ window: whole, clip: whole, answer: answer({ language: 'und', answer: ' ', transcript: [say('1:00:05', '1:00:09.5', 't')] }) }],
		usage: { input: 1234567, output: 1 },
		model: 'm',
		resolution: 'low',
		focus: 'q',
	});
	expect(text).toContain('Video, 1:06:40, 1920x1080. Described in full by m at low resolution. Tokens: 1,234,567 in, 1 out.');
	expect(text).toContain('- 1:00:05-1:00:10 Speaker 1: t');
	expect(text).toContain('Languages: unknown');
	expect(text).toContain('## Answer\n\nGemini gave no answer.');
});

test('a start that cannot be read goes to its window\'s start', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('garbled', '00:03', 'unreadable start')], on_screen_text: [{ at: 'soon', text: 'SCREEN' }] }) },
		{ ...W2, answer: answer({ transcript: [say('later', '25:00', 'second window')] }) },
	]);
	expect(text).toContain('- 00:00-00:03 Speaker 1: unreadable start');
	expect(text).toContain('- 00:00 SCREEN');
	expect(text).toContain('- 20:00-25:00 Speaker 1: second window');
});

// The cases the second review raised, each against two 20-minute windows with 30-second overlaps.
const count = (text: string, what: string) => text.split(what).length - 1;
const ALPHA = 'Sentence alpha is first.';
const BETA = 'Sentence beta comes after it.';

test('one window merging two sentences that the other splits loses neither', () => {
	const merged = (start: string) => say(start, '20:10', `${ALPHA} ${BETA}`);
	for (const [w1, w2] of [
		[[merged('19:56')], [say('19:56', '19:59', ALPHA), say('19:59', '20:10', BETA)]],
		[[say('19:56', '19:59', ALPHA), say('19:59', '20:10', BETA)], [merged('19:56')]],
		[[say('19:58', '20:00', ALPHA), say('20:03', '20:10', BETA)], [merged('19:58')]],
		[[merged('20:01')], [say('20:01', '20:04', ALPHA), say('20:04', '20:10', BETA)]],
	]) {
		const text = draw([{ ...W1, answer: answer({ transcript: w1 }) }, { ...W2, answer: answer({ transcript: w2 }) }]);
		expect({ alpha: count(text, 'alpha'), beta: count(text, 'beta') }).toEqual({ alpha: 1, beta: 1 });
	}
});

test('a short sentence one window joins to the next is not lost', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:50', '19:55', 'We shipped the new build today.'), say('19:55', '20:12', 'Yes. And the tests all passed on every platform we run.')] }) },
		{ ...W2, answer: answer({ transcript: [say('19:50', '19:57', 'We shipped the new build today. Yes.'), say('19:57', '20:12', 'And the tests all passed on every platform we run.')] }) },
	]);
	expect(count(text, 'Yes.')).toBe(1);
	expect(count(text, 'every platform')).toBe(1);
});

test('a long line centred on a boundary is kept once', () => {
	const long = say('19:48', '20:08', 'this is one long sentence that runs across the boundary');
	const text = draw([{ ...W1, answer: answer({ transcript: [long] }) }, { ...W2, answer: answer({ transcript: [{ ...long }] }) }]);
	expect(count(text, 'one long sentence')).toBe(1);
});

test('a scene across the whole overlap is joined into one entry', () => {
	const text = draw([
		{ ...W1, answer: answer({ timeline: [{ start: '18:20', end: '20:30', description: 'the results slide' }] }) },
		{ ...W2, answer: answer({ timeline: [{ start: '19:30', end: '21:40', description: 'results slide' }] }) },
	]);
	expect(text).toContain('## Timeline\n\n- 18:20-21:40 the results slide\n\n');
});

test('scenes the two windows cut differently leave no stretch uncovered', () => {
	const text = draw([
		{ ...W1, answer: answer({ timeline: [{ start: '19:00', end: '19:50', description: 'scene one' }, { start: '19:50', end: '20:30', description: 'scene two' }] }) },
		{ ...W2, answer: answer({ timeline: [{ start: '19:30', end: '20:20', description: 'scenes one and two' }, { start: '20:20', end: '21:00', description: 'scene three' }] }) },
	]);
	expect(text).toContain('- 19:00-19:50 scene one\n- 19:50-20:30 scene two\n- 20:20-21:00 scene three');
});

test('a scene timed on opposite sides of a boundary is kept once, either way round', () => {
	for (const [a, b] of [['20:01', '19:59'], ['19:59', '20:01']]) {
		const text = draw([
			{ ...W1, answer: answer({ timeline: [{ start: a, end: '20:20', description: 'title card' }] }) },
			{ ...W2, answer: answer({ timeline: [{ start: b, end: '20:20', description: 'a title card' }] }) },
		]);
		expect(count(text, 'title card')).toBe(1);
	}
});

test('a line timed a little late by the window after is kept once', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:59', '20:02', 'the meeting starts at nine thirty')], on_screen_text: [{ at: '19:59', text: 'AGENDA' }] }) },
		{ ...W2, answer: answer({ transcript: [say('20:01', '20:03', 'The meeting starts at nine thirty.')], on_screen_text: [{ at: '20:02', text: 'Agenda' }] }) },
	]);
	expect(count(text, 'nine thirty')).toBe(1);
	expect(count(text.toLowerCase(), 'agenda')).toBe(1);
});

test('across a gap exactly as wide as two overlaps, the touching clips do not repeat an entry', () => {
	const text = render({
		media: media(180),
		whole: { start: 0, end: 180 },
		parts: [
			{ window: { start: 0, end: 60 }, clip: { start: 0, end: 90 }, answer: answer({ on_screen_text: [{ at: '01:30', text: 'RESULTS SLIDE' }], transcript: [say('01:30', '01:32', 'seam line')] }) },
			{ window: { start: 60, end: 120 }, reason: 'the answer reached the output limit' },
			{ window: { start: 120, end: 180 }, clip: { start: 90, end: 180 }, answer: answer({ on_screen_text: [{ at: '01:30', text: 'RESULTS SLIDE' }], transcript: [say('01:30', '01:32', 'seam line')] }) },
		],
		usage: { input: 1, output: 1 },
		model: 'm',
		resolution: 'high',
	});
	expect(count(text, 'RESULTS SLIDE')).toBe(1);
	expect(count(text, 'seam line')).toBe(1);
});

test('Chinese lines that differ by one character, and symbol-only text, are kept once', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:59', '20:02', '今天我们来详细讨论一下这个问题。')], on_screen_text: [{ at: '20:01', text: '→' }] }) },
		{ ...W2, answer: answer({ transcript: [say('20:00', '20:03', '今天我们来仔细讨论一下这个问题。')], on_screen_text: [{ at: '20:01', text: '→' }] }) },
	]);
	expect(count(text, '讨论一下')).toBe(1);
	expect(count(text, '→')).toBe(1);
});

test('different short lines near a boundary are both kept', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:59', '19:59', 'Yes.')] }) },
		{ ...W2, answer: answer({ transcript: [say('20:00', '20:00', 'No.')] }) },
	]);
	expect(text).toContain('Yes.');
	expect(text).toContain('No.');
});

// The cases the third review raised.
test('a sentence the window after holds only inside a segment begun before the boundary is kept', () => {
	const FIRST = 'We spent the whole morning testing the new build on every device.';
	const SECOND = 'Then the release went out at noon.';
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:55', '20:02', FIRST), say('20:03', '20:08', SECOND)] }) },
		{ ...W2, answer: answer({ transcript: [say('19:55', '20:08', `${FIRST} ${SECOND}`)] }) },
	]);
	expect({ first: count(text, 'whole morning'), second: count(text, 'release went out') }).toEqual({ first: 1, second: 1 });
});

test('a scene the window after holds only inside a longer one begun before the boundary is kept, and covers up to the next', () => {
	const text = draw([
		{ ...W1, answer: answer({ timeline: [{ start: '19:40', end: '20:05', description: 'host at the desk' }, { start: '20:05', end: '20:30', description: 'guest joins and sits down' }] }) },
		{ ...W2, answer: answer({ timeline: [{ start: '19:40', end: '20:40', description: 'host at the desk, joined by a guest' }, { start: '20:40', end: '22:00', description: 'interview' }] }) },
	]);
	expect(text).toContain('- 19:40-20:05 host at the desk\n- 20:05-20:40 guest joins and sits down\n- 20:40-22:00 interview');
});

test('a reply that repeats or echoes the line before it is kept', () => {
	for (const [a, b] of [['Good morning.', 'Good morning.'], ['Yes.', 'Yes.'], ['Is the build ready?', 'The build is ready.']]) {
		const lines = [say('19:58', '19:59', a!), { ...say('20:01', '20:02', b!), speaker: 'Speaker 2' }];
		const text = draw([{ ...W1, answer: answer({ transcript: lines }) }, { ...W2, answer: answer({ transcript: lines.map(l => ({ ...l })) }) }]);
		expect(count(text, 'Speaker 2:')).toBe(1);
		expect(count(text, 'Speaker 1:')).toBe(1);
	}
});

test('a short line is kept when the other window times the longer line beside it on the other side', () => {
	const text = draw([
		{ ...W1, answer: answer({ transcript: [{ ...say('19:59', '19:59', 'Okay.'), speaker: 'Speaker 2' }, say('20:00', '20:05', 'Okay, so the plan is to ship on Monday.')] }) },
		{ ...W2, answer: answer({ transcript: [{ ...say('19:59', '19:59', 'Okay.'), speaker: 'Speaker 2' }, say('19:59', '20:05', 'Okay, so the plan is to ship on Monday.')] }) },
	]);
	expect(text).toContain('Speaker 2: Okay.');
	expect(count(text, 'ship on Monday')).toBe(1);
});

test('a scene longer than a window keeps growing across each boundary', () => {
	const windows = [0, 75, 150, 225].map(start => ({ window: { start, end: start + 75 }, clip: { start: Math.max(0, start - 30), end: Math.min(300, start + 105) } }));
	const scene = (start: string, end: string, description: string) => ({ start, end, description });
	const text = render({
		media: media(300),
		whole: { start: 0, end: 300 },
		parts: [
			{ ...windows[0]!, answer: answer({ timeline: [scene('00:50', '01:45', 'host talks to camera')] }) },
			{ ...windows[1]!, answer: answer({ timeline: [scene('00:50', '03:00', 'host talks to camera')] }) },
			{ ...windows[2]!, answer: answer({ timeline: [scene('02:00', '03:20', 'host talks to camera'), scene('03:20', '04:15', 'demo')] }) },
			{ ...windows[3]!, answer: answer({ timeline: [scene('03:20', '05:00', 'demo')] }) },
		],
		usage: { input: 1, output: 1 },
		model: 'm',
		resolution: 'high',
	});
	expect(text).toContain('## Timeline\n\n- 00:50-03:20 host talks to camera\n- 03:20-05:00 demo\n\n');
});

test('a scene cut at the clip end takes its end from the later scene that spans the cut, however that window split it', () => {
	const w1 = [{ start: '19:00', end: '19:50', description: 'presenter at the lectern' }, { start: '19:50', end: '20:30', description: 'presenter walks to the screen' }];
	for (const w2 of [
		[{ start: '19:30', end: '21:00', description: 'presenter at the lectern, then at the screen' }, { start: '21:00', end: '22:00', description: 'audience questions' }],
		[{ start: '19:30', end: '19:56', description: 'lectern' }, { start: '19:56', end: '21:00', description: 'at the screen' }, { start: '21:00', end: '22:00', description: 'audience questions' }],
	]) {
		const text = draw([{ ...W1, answer: answer({ timeline: w1 }) }, { ...W2, answer: answer({ timeline: w2 }) }]);
		expect(text).toContain('- 19:50-21:00 presenter walks to the screen\n- 21:00-22:00 audience questions');
	}
});

test('a sentence the window before merged across the boundary is not repeated by the window after', () => {
	const FIRST = 'We spent the whole morning testing the new build on every device.';
	const SECOND = 'Then the release went out at noon.';
	const text = draw([
		{ ...W1, answer: answer({ transcript: [say('19:55', '20:10', `${FIRST} ${SECOND}`)] }) },
		{ ...W2, answer: answer({ transcript: [say('19:55', '20:04', FIRST), say('20:05', '20:10', SECOND)] }) },
	]);
	expect({ first: count(text, 'whole morning'), second: count(text, 'release went out') }).toEqual({ first: 1, second: 1 });
});
