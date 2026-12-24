// Turns a conversation into one quoted transcript that another model can read.

export type Block = { type: string; [field: string]: unknown };
export type Row = { role: 'user' | 'assistant'; content: string | readonly Block[] };
type Piece = { text: string; image?: Block };

// shortcut: one fixed size for every Claude model (about 350k tokens), make it a setting if a reviewer with a smaller context window is wanted.
const MAX_CHARS = 1_200_000;
const MAX_PIECE_CHARS = 60_000;
// Claude Code refuses a request over 3.5 MiB, so pictures get what the text leaves free.
const MAX_IMAGE_CHARS = 1_500_000;

function clip(text: string): string {
	if (text.length <= MAX_PIECE_CHARS) return text;
	const half = MAX_PIECE_CHARS / 2;
	return `${text.slice(0, half)}\n[${text.length - MAX_PIECE_CHARS} characters left out]\n${text.slice(-half)}`;
}

// The transcript holds files and web pages, so nothing in it may close the tags that mark it as quoted.
export function quote(text: string): string {
	return text.replace(/<(?=\/?(?:transcript|latest|question)\b)/gi, '<\\');
}

// They can also hold a line that looks like one of the labels below, so it is escaped: only a real label says who is speaking.
function unlabel(text: string): string {
	return text.replace(/^\[(?=(?:user|assistant|result of|error of)\b)/gim, '\\[');
}

function pieces(rows: readonly Row[]): Piece[][] {
	const tools = new Map<unknown, unknown>();
	const read = (label: string, content: Row['content']): Piece[] => {
		const blocks = typeof content === 'string' ? [{ type: 'text', text: content } as Block] : content;
		return blocks.flatMap((block): Piece[] => {
			switch (block.type) {
				case 'text':
					return block.text ? [{ text: `[${label}]\n${unlabel(clip(String(block.text)))}` }] : [];
				case 'tool_use':
					tools.set(block.id, block.name);
					return [{ text: `[${label} calls ${block.name}]\n${clip(JSON.stringify(block.input ?? {}))}` }];
				case 'tool_result': {
					const name = `${block.is_error ? 'error' : 'result'} of ${tools.get(block.tool_use_id) ?? 'a tool'}`;
					return read(name, (block.content ?? '') as Row['content']);
				}
				case 'image': {
					const source = block.source as { type?: string } | undefined;
					return [{ text: `[${label}: picture]`, image: source?.type === 'base64' ? { type: 'image', source } : undefined }];
				}
				// Private reasoning stays private: asking a model to work from another's can be refused.
				case 'thinking':
				case 'redacted_thinking':
					return [];
				default:
					return [{ text: `[${label}: ${block.type} left out]` }];
			}
		});
	};
	return rows.map(row => read(row.role, row.content));
}

// Keeps the first message (the task, or the summary after a compaction) and as much of the newest work as fits.
export function transcript(rows: readonly Row[], maxChars = MAX_CHARS): Block[] {
	const [first = [], ...later] = pieces(rows);
	const rest = later.flat();
	let room = maxChars - first.reduce((sum, piece) => sum + piece.text.length, 0);
	let start = rest.length;
	for (; start > 0; start--) {
		const size = rest[start - 1]!.text.length;
		if (size > room) break;
		room -= size;
	}
	const kept = [...first, ...(start ? [{ text: `[${start} earlier entries left out]` }] : []), ...rest.slice(start)] as Piece[];

	let imageRoom = MAX_IMAGE_CHARS;
	const shown = new Set<Piece>();
	for (const piece of [...kept].reverse()) {
		if (!piece.image) continue;
		imageRoom -= JSON.stringify(piece.image).length;
		if (imageRoom < 0) break;
		shown.add(piece);
	}

	const blocks: Block[] = [];
	let text = '';
	for (const piece of kept) {
		text += `${quote(piece.text)}${piece.image && !shown.has(piece) ? ' (left out)' : ''}\n\n`;
		if (!shown.has(piece)) continue;
		blocks.push({ type: 'text', text }, piece.image!);
		text = '';
	}
	return text ? [...blocks, { type: 'text', text }] : blocks;
}

// What the request that `from` continues may lack: Claude's newest message, and the one before it with its results.
// Claude Code goes on holding the request before last until the newest reply has finished streaming, and a tool can run before that.
export function latest(rows: readonly Row[]): string {
	const start = rows.flatMap((row, i) => (row.role === 'assistant' ? [i] : [])).slice(-2)[0];
	return start === undefined ? '' : textOf(transcript(rows.slice(start)));
}

export function textOf(blocks: readonly Block[]): string {
	return blocks.map(block => (block.type === 'text' ? block.text : '')).join('').trim();
}
