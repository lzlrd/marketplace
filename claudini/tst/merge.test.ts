// merge() against simulated windows: a known run of sentences across a boundary, which each window
// groups into lines in its own way, times with jitter, and cuts at the edges of its clip.

import { expect, test } from 'bun:test';
import { merge, wordsOf, type Entry, type Side } from '../src/merge.ts';

// A small deterministic generator, so a failure can be replayed from its seed.
function random(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 2 ** 32;
	};
}

const COMMON = 'the a is to and of we it that this on for with so then now just really okay yes right build ship test plan team today release'.split(' ');

interface Sentence {
	id: number;
	start: number;
	end: number;
	words: string[];
}

function conversation(rand: () => number, from: number, to: number): Sentence[] {
	const out: Sentence[] = [];
	let t = from;
	for (let id = 0; t < to; id++) {
		const length = 2 + Math.floor(rand() * 7);
		const count = 1 + Math.floor(rand() * 9);
		const words = Array.from({ length: count }, () => COMMON[Math.floor(rand() * COMMON.length)]!);
		// One word that only this sentence says, so it can be found in the result.
		words.splice(Math.floor(rand() * (count + 1)), 0, `s${id}x`);
		out.push({ id, start: t, end: t + length, words });
		t += length + (rand() < 0.3 ? Math.floor(rand() * 3) : 0);
	}
	return out;
}

// What one window reports of the sentences: those its clip reaches, the edge ones cut to the words
// it heard, grouped one or two to a line, every time rounded to the second with up to 1.5 s jitter,
// and each common word misheard as another one time in twenty.
function report(rand: () => number, sentences: Sentence[], clip: { start: number; end: number }): Entry[] {
	const heard = sentences.flatMap(s => {
		if (s.end <= clip.start || s.start >= clip.end) return [];
		const share = (Math.min(s.end, clip.end) - Math.max(s.start, clip.start)) / (s.end - s.start);
		const n = Math.max(1, Math.round(s.words.length * share));
		const words = s.start < clip.start ? s.words.slice(-n) : s.words.slice(0, n);
		return [{ start: Math.max(s.start, clip.start), end: Math.min(s.end, clip.end), words }];
	});
	const lines: Entry[] = [];
	const jitter = () => (rand() - 0.5) * 3;
	for (let k = 0; k < heard.length; ) {
		const group = heard.slice(k, k + (rand() < 0.4 ? 2 : 1));
		k += group.length;
		const words = group.flatMap(g => g.words).map(w => (!w.endsWith('x') && rand() < 0.05 ? COMMON[Math.floor(rand() * COMMON.length)]! : w));
		const start = Math.min(Math.max(Math.round(group[0]!.start + jitter()), clip.start), clip.end);
		const end = Math.max(start, Math.min(Math.round(group.at(-1)!.end + jitter()), clip.end));
		lines.push({ start, end, words: wordsOf(words.join(' ')), body: words.join(' ') });
	}
	return lines;
}

function check(label: string, seeds: number, windows: { start: number; end: number }[], overlap: number, span: [number, number]) {
	let sentences = 0;
	let repeated = 0;
	const last = windows.at(-1)!.end;
	for (let seed = 1; seed <= seeds; seed++) {
		const rand = random(seed);
		const truth = conversation(rand, span[0], span[1]);
		const sides: Side[] = windows.map(window => {
			const clip = { start: Math.max(0, window.start - overlap), end: Math.min(last, window.end + overlap) };
			return { window, clip, entries: report(rand, truth, clip) };
		});
		const text = merge('transcript', sides).map(e => e.body).join(' | ');
		for (const s of truth) {
			// Only sentences that every window whose clip reaches them heard whole.
			const partial = sides.some(side => s.start < side.clip.end && s.end > side.clip.start && (s.start < side.clip.start + 2 || s.end > side.clip.end - 2));
			if (partial) continue;
			const times = text.split(`s${s.id}x`).length - 1;
			if (times === 0) throw new Error(`${label}, seed ${seed}: sentence ${s.id} (${s.start}-${s.end}) was lost:\n${text}`);
			sentences++;
			if (times > 1) repeated++;
		}
	}
	console.error(`${label}: ${sentences} sentences, ${repeated} repeated (${((100 * repeated) / sentences).toFixed(2)}%)`);
	return repeated / sentences;
}

test('across thousands of simulated boundaries no sentence in the shared media is lost', () => {
	// Duplicates are the price of never losing a line. With every word misheard one time in twenty,
	// far more than Gemini's two transcriptions of one clip differ, about 6.6% of these sentences
	// came back twice.
	expect(check('two 20-minute windows', 3000, [{ start: 0, end: 1200 }, { start: 1200, end: 2400 }], 30, [1140, 1260])).toBeLessThan(0.08);
});

test('short windows, whose shared stretches meet, lose nothing either', () => {
	const windows = [0, 90, 180, 270].map(start => ({ start, end: start + 90 }));
	expect(check('four 90-second windows', 2000, windows, 30, [0, 360])).toBeLessThan(0.08);
});
