/** What a rejection says, whatever was thrown, and never nothing: the desktop's shell rejects with
 * a plain string, not an Error. */
export function errorMessage(e: unknown): string {
	const message = (e as { message?: unknown } | null | undefined)?.message;
	return String(message || e || "Unknown error");
}
