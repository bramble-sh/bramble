const crypto = globalThis.crypto;

const BREACH_CHECK_TIMEOUT_MS = 10_000;

/** How long a breach result stands before it is checked again. */
export const BREACH_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;

/** Never checked, checked over a week ago, or stamped in the future by a wrong clock, which would
 * otherwise never come due. */
export function isBreachCheckDue(breach: { checkedAt: number } | undefined, now: number): boolean {
	if (!breach || breach.checkedAt > now) return true;
	return now - breach.checkedAt > BREACH_RECHECK_MS;
}

/** The hash endings in a range answer that are in a breach; padding lines count zero. Throws for
 * anything else a server, or a network's sign-in page, answers with. */
function breachedEndings(body: string): Set<string> {
	const lines = body.split("\n").map((l) => l.trim());
	const list = lines.filter((l) => l !== "").map((l) => /^([0-9A-F]{35}):(\d+)$/i.exec(l));
	if (list.length === 0 || list.includes(null)) throw new Error("not a range list");
	return new Set(list.flatMap((m) => (m && Number(m[2]) > 0 ? [String(m[1]).toUpperCase()] : [])));
}

/** True if `password`'s SHA-1 appears in the HIBP range API (k-anonymity). Throws on network failure
 * and on an answer that isn't one. */
async function isPasswordLeaked(password: string) {
	if (typeof password !== "string") throw new Error("Password must be a string");

	const hashedPassword = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(password));
	const hashedPasswordString = Array.from(new Uint8Array(hashedPassword))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	const firstFive = hashedPasswordString.substring(0, 5).toUpperCase();
	// A save awaits this, so a network that never answers must not hold it. A timer rather than
	// AbortSignal.timeout, which iOS 15 WebViews lack.
	const abort = new AbortController();
	const timer = setTimeout(() => abort.abort(), BREACH_CHECK_TIMEOUT_MS);
	try {
		const response = await fetch(`https://api.pwnedpasswords.com/range/${firstFive}`, {
			// Tells HIBP to pad the response set so an on-path observer can't
			// infer which range was actually queried. No-op on the result.
			headers: { "Add-Padding": "true" },
			signal: abort.signal,
		});
		if (!response.ok) throw new Error(`HIBP answered ${response.status}`);
		const endings = breachedEndings(await response.text());
		return endings.has(hashedPasswordString.substring(5).toUpperCase());
	} finally {
		clearTimeout(timer);
	}
}

/** Check a password against HIBP. Returns undefined on any failure so callers fail-open (not "safe"). */
export async function checkPasswordBreach(
	password: string,
): Promise<{ leaked: boolean; checkedAt: number } | undefined> {
	if (!password) return undefined;
	try {
		const leaked = await isPasswordLeaked(password);
		return { leaked, checkedAt: Date.now() };
	} catch {
		return undefined;
	}
}
