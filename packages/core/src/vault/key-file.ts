// Making a key file, the second factor that is a file or a code written down. The Rust core reads
// one back (`readKeyFile`, core-rust/src/two_factor.rs) and derives its secret, so every app takes
// the same files.
//
//   id(4) secret(26) check(2), in groups of four. The check is the first 10 bits of SHA-256 over the
//   30 characters before it, so a slip in copying it down is caught as one.

import { bytesToBase64 } from "../util/bytes";
import { CODE_ALPHABET, randomCodeChars } from "./recovery-code";

const ID_LEN = 4;
const SECRET_LEN = 26;

/** A new key file's code, as shown: `K7QM-0123-…`. */
export function makeKeyFileCode(): Promise<string> {
	return withCheck(randomCodeChars(ID_LEN + SECRET_LEN));
}

export async function withCheck(chars: string): Promise<string> {
	const hash = new Uint8Array(
		await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(chars)),
	);
	const bits = (hash[0]! << 8) | hash[1]!;
	const check = CODE_ALPHABET[bits >> 11]! + CODE_ALPHABET[(bits >> 6) & 0x1f]!;
	return (chars + check).match(/.{4}/g)!.join("-");
}

/** Which key file it is. Not secret: a slot names it, so the app can ask for the right one. */
export const keyFileId = (code: string): string => code.slice(0, ID_LEN);

/** The one line that counts, which is also what the QR code holds. */
export const keyFileLine = (code: string): string => `bramble-key-1 ${code}`;

export const keyFileText = (code: string): string =>
	`Bramble key file. Keep it apart from your vault and its backups.\n${keyFileLine(code)}\n`;

export const keyFileName = (code: string): string => `bramble-key-${keyFileId(code)}.txt`;

/** Its slot's params (vault/two-factor-slot.ts). */
export const keyFileParams = (keyId: string): string =>
	bytesToBase64(new TextEncoder().encode(keyId));
