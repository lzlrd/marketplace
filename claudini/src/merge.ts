// Merges the entries of overlapping windows into one list.

// Each request hears OVERLAP_S into its neighbours, so near a boundary both windows report the
// same speech, text and scenes, each segmenting and timing them in its own way. At each boundary,
// in this order:
// 1. An entry belongs to the window its start falls in, so each window answers for one unbroken
//    stretch. The window before a boundary heard each line it keeps to the end, unless one line
//    runs longer than the overlap.
// 2. A line or scene cut off at the end of the earlier clip takes the end, and for a line the
//    words, of the later window's copy, which heard it whole; a scene takes the end of the later
//    window's scene that spans the moment it was cut, and a joined scene can be joined again at
//    the next boundary.
// 3. An entry from the shared media that neither window kept, and that the kept entries around
//    it do not cover, is kept after all, so a line the two windows segment differently is never
//    lost.
// 4. A kept entry that one kept entry from the other window wholly covers is dropped, unless
//    either window lists the two as separate entries, which shows they are different lines (a
//    "Yes." said twice, or an answer that echoes its question). An entry another was dropped for
//    is never dropped itself, and what the drops leave uncovered is rescued again.
// "Covers" means, for a scene, that the entries it touches in time span three quarters of it,
// and for a line or on-screen text that they hold its words: all of them for a rescue, and all
// but one in seven to call two copies the same. Where it is unsure, the merge keeps a duplicate
// rather than lose a line, and it rescues again after the drops.

import type { Window } from './gemini.ts';

// How far apart in time two requests can put one entry.
export const SLACK = 4;

export type Kind = 'timeline' | 'transcript' | 'screen';

export interface Entry {
	start: number;
	end: number;
	words: Set<string>;
	body: string;
}

// An answered window: what it answers for, what Gemini heard, and what it reported.
export interface Side {
	window: Window;
	clip: Window;
	entries: Entry[];
}

// Chinese, Japanese and the Thai-family scripts are written without spaces, so a run of them is
// split into pairs of characters; text with no letters or digits, such as an arrow, is one word.
const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;

export function wordsOf(text: string): Set<string> {
	const words: string[] = [];
	for (const [run] of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
		const chars = [...run];
		if (chars.length > 1 && UNSPACED.test(run)) for (let k = 1; k < chars.length; k++) words.push(chars[k - 1]! + chars[k]!);
		else words.push(run);
	}
	const bare = text.replace(/\s+/g, ' ').trim();
	return new Set(words.length || !bare ? words : [bare]);
}

export function merge(kind: Kind, parts: (Side | null)[]): Entry[] {
	const touches = (a: Entry, b: Entry) => a.start - SLACK <= b.end && b.start - SLACK <= a.end;

	// Whether the entries e touches in time hold it. Strictly, every word of a line must be there,
	// as for a rescue, where a word only e has may be a short sentence of its own. Loosely, one
	// word in seven may differ, as two transcriptions of one sentence can, which is enough to call
	// two copies the same. A scene is held when they span three quarters of it.
	function covered(e: Entry, by: Entry[], loose = false): boolean {
		const near = by.filter(b => b !== e && touches(e, b));
		if (!near.length) return false;
		if (kind === 'timeline') {
			if (e.end <= e.start) return near.some(b => b.start - 1 <= e.start && e.start <= b.end + 1);
			// The share of e's span that the near scenes cover, their overlaps counted once.
			let spanned = 0;
			let reached = e.start;
			for (const b of [...near].sort((x, y) => x.start - y.start)) {
				const from = Math.max(b.start, reached);
				const to = Math.min(b.end, e.end);
				if (to > from) spanned += to - from;
				reached = Math.max(reached, to);
			}
			return spanned / (e.end - e.start) >= 0.75;
		}
		const words = new Set(near.flatMap(b => [...b.words]));
		let missing = 0;
		for (const word of e.words) if (!words.has(word)) missing++;
		return missing <= (loose ? Math.floor(e.words.size / 7) : 0);
	}
	const alike = (a: Entry, b: Entry) => covered(a, [b], true) && covered(b, [a], true);

	// 1. What each window answers for: its own range, or all of its clip on a side next to a gap,
	// up to where the clip of an answered window past that gap starts.
	const kept: Set<Entry>[] = parts.map((side, i) => {
		if (!side) return new Set();
		const before = parts[i - 1];
		const after = parts[i + 1];
		const lo = before === undefined ? -Infinity : before ? side.window.start : side.clip.start;
		const beyond = parts[i + 2];
		const hi = after === undefined ? Infinity : after ? side.window.end : Math.min(side.clip.end + 1, beyond ? beyond.clip.start : Infinity);
		return new Set(side.entries.filter(e => e.start >= lo && e.start < hi));
	});

	for (let i = 0; i + 1 < parts.length; i++) {
		const left = parts[i];
		const right = parts[i + 1];
		if (!left || !right) continue;
		const at = left.window.end;
		const keptLeft = kept[i]!;
		const keptRight = kept[i + 1]!;
		const shared = left.clip.end - right.clip.start;
		if (shared < 2) continue;
		const inShared = (e: Entry) => e.start >= right.clip.start - 1 && e.start <= left.clip.end + 1;

		// Everything kept so far up to the window before this boundary, since a scene joined at an
		// earlier boundary can reach this one.
		const earlier = () => kept.slice(0, i + 1).flatMap(set => [...set]);

		// 2. What the earlier clip cut off, the later window heard whole: for a scene, the later
		// window's scene that spans the moment of the cut and began in the first half of the cut
		// scene (or as early as the later clip allows), so a new scene the later window saw start
		// shortly before the cut is not swallowed; for a line, the later window's copy if the line
		// began inside the later clip. Every entry kept so far is looked at, so a scene joined at the
		// last boundary can grow again, and this runs again after each rescue below.
		const repair = () => {
			for (const x of earlier()) {
				if (x.end < left.clip.end - 1) continue;
				const whole = kind === 'timeline'
					? right.entries.find(y => y.start <= Math.max((x.start + x.end) / 2, right.clip.start + 1) && y.end > x.end)
					: x.start > right.clip.start + 1
						? right.entries.find(y => Math.abs(y.start - x.start) <= SLACK && y.end > x.end && covered(x, [y], true))
						: undefined;
				if (!whole) continue;
				x.end = whole.end;
				if (kind !== 'timeline') {
					x.body = whole.body;
					x.words = whole.words;
				}
			}
		};
		repair();

		// 3. Rescue what neither window kept and nothing kept covers, nearest the boundary first. A
		// copy dropped below as the same as another is not rescued again.
		const dropped = new Set<Entry>();
		// An entry another was dropped for keeps what that one said, so it is never dropped itself.
		const holders = new Set<Entry>();
		const rescue = () => {
			const all = [...left.entries, ...right.entries];
			const candidates = all.filter(e => !keptLeft.has(e) && !keptRight.has(e) && !dropped.has(e) && inShared(e)).sort((a, b) => Math.abs(a.start - at) - Math.abs(b.start - at));
			for (const e of candidates) {
				if (!covered(e, [...earlier(), ...keptRight])) (left.entries.includes(e) ? keptLeft : keptRight).add(e);
			}
			repair();
		};
		rescue();

		// 4. Drop a kept entry that one kept entry from the other window wholly covers, unless either
		// window lists the two as separate entries. Of two copies alike both ways, the later
		// window's goes.
		const drop = (x: Entry, own: Set<Entry>, ownEntries: Entry[], other: Entry[], otherEntries: Entry[]) => {
			if (!inShared(x)) return;
			if (holders.has(x)) return;
			const holder = other.find(y => covered(x, [y], true) && (!covered(y, [x], true) || own === keptRight));
			if (!holder) return;
			if (ownEntries.some(w => w !== x && alike(w, holder)) || otherEntries.some(w => w !== holder && alike(w, x))) return;
			own.delete(x);
			dropped.add(x);
			holders.add(holder);
		};
		for (const y of [...keptRight]) drop(y, keptRight, right.entries, earlier(), left.entries);
		for (const x of [...keptLeft]) drop(x, keptLeft, left.entries, [...keptRight], right.entries);
		// What a drop left uncovered is rescued again.
		rescue();
	}

	return kept.flatMap((set, part) => [...set].map(e => ({ e, part }))).sort((a, b) => a.e.start - b.e.start || a.part - b.part).map(({ e }) => e);
}
