import { expect, test } from 'bun:test';
import { formatDuration, formatTime, parseTime } from '../src/time.ts';

test('parseTime reads seconds and clock times', () => {
	expect(parseTime('90')).toBe(90);
	expect(parseTime('90.5')).toBe(90.5);
	expect(parseTime('90s')).toBe(90);
	expect(parseTime(' 1:30 ')).toBe(90);
	expect(parseTime('01:30')).toBe(90);
	expect(parseTime('75:30')).toBe(4530);
	expect(parseTime('1:15:30')).toBe(4530);
	expect(parseTime('00:05.250')).toBe(5.25);
});

test('parseTime refuses what is not a time', () => {
	for (const text of ['', 'soon', '1:60', '1:61:00', '1:2:3:4', '-5', '1:30pm']) expect(parseTime(text)).toBeUndefined();
});

test('formatTime prints MM:SS, or H:MM:SS for files of an hour or more', () => {
	expect(formatTime(0, false)).toBe('00:00');
	expect(formatTime(9.9, false)).toBe('00:09');
	expect(formatTime(4530, false)).toBe('75:30');
	expect(formatTime(4530, true)).toBe('1:15:30');
	expect(formatTime(65, true)).toBe('0:01:05');
	expect(formatTime(-3, false)).toBe('00:00');
});

test('formatDuration rounds and switches shape at an hour', () => {
	expect(formatDuration(9.83)).toBe('00:10');
	expect(formatDuration(3599.4)).toBe('59:59');
	expect(formatDuration(3600)).toBe('1:00:00');
});
