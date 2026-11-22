// Times as people and Gemini write them, and as claudini prints them.

// Reads "90", "90.5", "90s", "1:30", "75:30" or "1:15:30" as seconds; anything else is undefined.
export function parseTime(text: string): number | undefined {
	const value = text.trim().replace(/s$/i, '');
	if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
	const match = /^(?:(\d+):)?(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(value);
	if (!match) return undefined;
	const [, hours = '0', minutes, seconds] = match;
	if (Number(seconds) >= 60 || (match[1] !== undefined && Number(minutes) >= 60)) return undefined;
	return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

// Prints whole seconds as MM:SS, or as H:MM:SS when the file runs an hour or more, so every time
// in one result has the same shape.
export function formatTime(seconds: number, long: boolean): string {
	const total = Math.max(0, Math.floor(seconds));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const pad = (n: number) => String(n).padStart(2, '0');
	return long ? `${h}:${pad(m)}:${pad(s)}` : `${pad(h * 60 + m)}:${pad(s)}`;
}

export function formatDuration(seconds: number): string {
	return formatTime(Math.round(seconds), seconds >= 3600);
}
