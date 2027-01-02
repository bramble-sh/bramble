// Recovery code generation + normalization.
// WARNING: every wrap/unwrap call site MUST normalizeRecoveryCode() first so a
// code typed back with different casing/spacing/lookalikes still matches.

/** Crockford base32. A key file's code uses it too (vault/key-file.ts). */
export const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const GROUP = 5;
const GROUPS = 6; // 30 chars × 5 bits = 150 bits of entropy

/** Generate a 150-bit recovery code, grouped as XXXXX-XXXXX-...-XXXXX. */
export function generateRecoveryCode(): string {
	return randomCodeChars(GROUP * GROUPS)
		.match(/.{1,5}/g)!
		.join("-");
}

export function randomCodeChars(count: number): string {
	const bytes = new Uint8Array(count);
	globalThis.crypto.getRandomValues(bytes);
	let out = "";
	// & 0x1f spans exactly [0,32) so no modulo bias
	for (const b of bytes) out += CODE_ALPHABET[b & 0x1f];
	return out;
}

/** Canonicalize a code for the KDF: strip separators, uppercase, fold Crockford lookalikes (O to 0, I/L to 1). */
export function normalizeRecoveryCode(input: string): string {
	return input
		.toUpperCase()
		.replace(/[^0-9A-Z]/g, "")
		.replace(/O/g, "0")
		.replace(/[IL]/g, "1");
}
