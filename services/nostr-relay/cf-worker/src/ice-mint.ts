// Asking Cloudflare for TURN credentials. Pure, as ice-policy.ts is, so `node --test` covers it.

/** Well inside the 10 seconds an app waits for the whole answer (ICE_FETCH_TIMEOUT_MS). */
const MINT_TIMEOUT_MS = 5_000;

/** Cloudflare's answer, or why there is none. Never throws: a device without TURN still needs the
 * STUN servers the caller falls back to. */
export async function mintTurn(
	keyId: string,
	token: string,
	ttlSeconds: number,
	get: typeof fetch = fetch,
	timeoutMs = MINT_TIMEOUT_MS,
): Promise<{ minted: unknown } | { error: string }> {
	try {
		const res = await get(
			`https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
			{
				method: "POST",
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ ttl: ttlSeconds }),
				signal: AbortSignal.timeout(timeoutMs),
			},
		);
		if (!res.ok) return { error: `turn ${res.status}` };
		return { minted: await res.json() };
	} catch (e) {
		console.error("[ice-guard] mint failed", e);
		return { error: "turn unreachable" };
	}
}
