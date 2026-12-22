// The Worker's rate limits (Workers Rate Limiting) for the Node server: a count per key in a fixed
// window, in this process's memory. One process serves every request, so one count is the whole
// truth; a restart forgets the counts, as a new window would.

export function windowLimiter(
	limit: number,
	periodMs: number,
	now: () => number = Date.now,
): (key: string) => Promise<boolean> {
	let window = -1;
	let counts = new Map<string, number>();
	return async (key) => {
		const current = Math.floor(now() / periodMs);
		if (current !== window) {
			window = current;
			counts = new Map();
		}
		const n = (counts.get(key) ?? 0) + 1;
		counts.set(key, n);
		return n <= limit;
	};
}
