// HKDF-SHA256 subkeys and AES-256-GCM over WebCrypto, which every context we run in has. The single
// home for both, as util/hash.ts is for SHA-256.

const buf = (b: Uint8Array): BufferSource => b as BufferSource;
const IV_BYTES = 12;

/** A 32-byte subkey of `ikm` for the one use `info` names (empty salt). */
export async function hkdfSubkey(ikm: Uint8Array, info: string): Promise<Uint8Array> {
	const base = await crypto.subtle.importKey("raw", buf(ikm), "HKDF", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: new Uint8Array(0),
			info: buf(new TextEncoder().encode(info)),
		},
		base,
		256,
	);
	return new Uint8Array(bits);
}

function gcm(iv: Uint8Array, aad?: Uint8Array): AesGcmParams {
	return aad
		? { name: "AES-GCM", iv: buf(iv), additionalData: buf(aad) }
		: { name: "AES-GCM", iv: buf(iv) };
}

/** A fresh 12-byte IV, then the ciphertext and tag. */
export async function sealAesGcm(
	key: Uint8Array,
	plaintext: Uint8Array,
	aad?: Uint8Array,
): Promise<Uint8Array> {
	const k = await crypto.subtle.importKey("raw", buf(key), "AES-GCM", false, ["encrypt"]);
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const ct = new Uint8Array(await crypto.subtle.encrypt(gcm(iv, aad), k, buf(plaintext)));
	const out = new Uint8Array(IV_BYTES + ct.length);
	out.set(iv);
	out.set(ct, IV_BYTES);
	return out;
}

/** What sealAesGcm made; throws when the key, the bytes or `aad` differ. */
export async function openAesGcm(
	key: Uint8Array,
	sealed: Uint8Array,
	aad?: Uint8Array,
): Promise<Uint8Array> {
	const k = await crypto.subtle.importKey("raw", buf(key), "AES-GCM", false, ["decrypt"]);
	const iv = sealed.slice(0, IV_BYTES);
	return new Uint8Array(await crypto.subtle.decrypt(gcm(iv, aad), k, buf(sealed.slice(IV_BYTES))));
}
