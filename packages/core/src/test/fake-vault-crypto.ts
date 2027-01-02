// A vault crypto for tests that change a vault through the hooks and look at what each slot opens
// afterwards. Nothing is encrypted: a key is a name, sealed text says which key it is under, and the
// bytes of a slot stand for what is kept here about it. The real crypto runs in the command-line
// app's integration tests.

import type { CryptoAdapter, EncryptedPayload } from "../adapters/crypto";
import { base64ToBytes, bytesToBase64, bytesToHex } from "../util/bytes";
import type { FileMeta, FileSealer } from "../vault/file-mutations";
import {
	LEN_IV,
	LEN_SALT,
	LEN_SLOT_ID,
	LEN_VERIFIER,
	LEN_WRAP_IV,
	LEN_WRAPPED_VEK,
} from "../vault-format";
import { fill, twoFactorSlot } from "./vault-fixtures";

const b64 = (bytes: Uint8Array) => bytesToBase64(bytes);
const text = (s: string) => b64(new TextEncoder().encode(s));
const untext = (s: string) => new TextDecoder().decode(base64ToBytes(s));

type Used = Pick<
	CryptoAdapter,
	| "generateVek"
	| "rotateVek"
	| "lock"
	| "isLocked"
	| "onExternalLock"
	| "onExternalChange"
	| "generateSalt"
	| "generateSlotId"
	| "wrapVekPassword"
	| "unwrapVekPassword"
	| "verifyPasswordSlot"
	| "wrapVekWebauthn"
	| "unwrapVekWebauthn"
	| "unwrapVekTwoFactor"
	| "verifyTwoFactorPassword"
	| "rewrapTwoFactorSlots"
	| "makeTwoFactorSlots"
	| "readKeyFile"
	| "encryptEntry"
	| "decryptEntries"
	| "encryptWithVek"
	| "decryptWithVek"
	| "openPortableVault"
	| "openVaultBackup"
>;

export function fakeVaultCrypto(): CryptoAdapter & {
	key(): string | null;
	/** Attachments under the same keys. Their bytes go nowhere. */
	sealer: FileSealer;
} {
	let made = 0;
	let vek: string | null = null;
	const loaded = () => {
		if (vek === null) throw new Error("vault locked");
		return vek;
	};
	/** Distinct bytes each time. */
	const next = (n: number) => {
		made += 1;
		const bytes = fill(n, made);
		bytes[0] = made >> 8;
		bytes[1] = made & 0xff;
		return bytes;
	};
	/** By slot: what opens it alone, a password or a security key's secret. */
	const alone = new Map<string, { password: string; vek: string }>();
	const both = new Map<string, { password: string; secret: string; vek: string }>();

	const seal = (plain: string) => ({
		iv: b64(fill(LEN_IV, 0)),
		// Padded, as a real tag would: the format turns down a shorter one.
		ciphertext: text(JSON.stringify({ vek: loaded(), plain, tag: "0123456789abcdef" })),
	});
	const unseal = (ciphertext: string, under: string) => {
		const read = JSON.parse(untext(ciphertext)) as { vek: string; plain: string };
		if (read.vek !== under) throw new Error("aes decrypt: aead::Error");
		return read.plain;
	};
	const opens = (ciphertext: string, under: string) => {
		try {
			return unseal(ciphertext, under);
		} catch {
			return null;
		}
	};
	const wrapKey = (fek: string) => ({ wrappedFek: seal(fek).ciphertext, fekIv: "iv" });
	const sealMeta = (fek: string, meta: FileMeta) => ({
		metaBlob: text(JSON.stringify({ fek, meta })),
		metaIv: "iv",
	});
	const sealer: FileSealer = {
		seal: async (_source, meta) => {
			const fek = `fek ${bytesToHex(next(2))}`;
			return {
				file: {
					hash: bytesToHex(next(32)),
					size: 16,
					noncePrefix: "np",
					...wrapKey(fek),
					...sealMeta(fek, meta),
				},
				scrub: null,
			};
		},
		resealMeta: async (record, meta) => sealMeta(unseal(record.wrappedFek, loaded()), meta),
		describe: async (record) => {
			const fek = unseal(record.wrappedFek, loaded());
			const sealed = JSON.parse(untext(record.metaBlob)) as { fek: string; meta: FileMeta };
			if (sealed.fek !== fek) throw new Error("aes decrypt: aead::Error");
			return sealed.meta;
		},
	};
	const slotFor = (
		password: string,
		salt: number,
		factor: number,
		params: Uint8Array,
		secret: string,
	) => {
		const payload = twoFactorSlot(factor, params, salt).payload;
		// Its verifier: new for every slot made.
		payload.set(next(LEN_VERIFIER), payload.length - 152);
		const key = b64(payload);
		both.set(key, { password, secret, vek: loaded() });
		return key;
	};

	const wrapVek = (password: string, slotIdB64: string) => {
		alone.set(slotIdB64, { password, vek: loaded() });
		return {
			verifier: b64(next(LEN_VERIFIER)),
			wrapIv: b64(next(LEN_WRAP_IV)),
			wrappedVek: b64(next(LEN_WRAPPED_VEK)),
		};
	};
	const unwrapVek = (password: string, slotIdB64: string) => {
		const slot = alone.get(slotIdB64);
		if (slot?.password !== password) return false;
		vek = slot.vek;
		return true;
	};

	const crypto: Used = {
		generateVek: async () => {
			vek = `vek ${bytesToHex(next(2))}`;
		},
		rotateVek: async () => {
			loaded();
			vek = `vek ${bytesToHex(next(2))}`;
		},
		lock: async () => {
			vek = null;
		},
		isLocked: async () => vek === null,
		onExternalLock: () => () => {},
		onExternalChange: () => () => {},
		generateSalt: async () => b64(next(LEN_SALT)),
		generateSlotId: async () => b64(next(LEN_SLOT_ID)),
		wrapVekPassword: async ({ password, slotIdB64 }) => wrapVek(password, slotIdB64),
		unwrapVekPassword: async ({ password, slotIdB64 }) => unwrapVek(password, slotIdB64),
		verifyPasswordSlot: async ({ password, slotIdB64 }) =>
			alone.get(slotIdB64)?.password === password,
		wrapVekWebauthn: async ({ hmacSecretB64, slotIdB64 }) => wrapVek(hmacSecretB64, slotIdB64),
		unwrapVekWebauthn: async ({ hmacSecretB64, slotIdB64 }) => unwrapVek(hmacSecretB64, slotIdB64),
		unwrapVekTwoFactor: async ({ password, payloadB64, secretB64 }) => {
			const slot = both.get(payloadB64);
			if (slot?.password !== password || slot.secret !== secretB64) return false;
			vek = slot.vek;
			return true;
		},
		verifyTwoFactorPassword: async (password, payload) => {
			const slot = both.get(payload);
			return slot?.vek === loaded() ? slot.password === password : null;
		},
		rewrapTwoFactorSlots: async (password, payloads) => {
			const salt = ++made & 0xff;
			return payloads.map((payload) => {
				const slot = both.get(payload);
				if (slot?.vek !== loaded()) return null;
				const bytes = base64ToBytes(payload);
				const params = bytes.slice(37, bytes.length - 152);
				return slotFor(password, salt, bytes[2]!, params, slot.secret);
			});
		},
		makeTwoFactorSlots: async (password, factors) => {
			const salt = ++made & 0xff;
			return factors.map((f) =>
				slotFor(password, salt, f.factor, base64ToBytes(f.paramsB64), f.secretB64),
			);
		},
		readKeyFile: async (given) => {
			const code = /[0-9A-Z]{4}(?:-[0-9A-Z]{4}){7}/.exec(given)?.[0];
			return code
				? { found: "ok", keyId: code.slice(0, 4), secret: text(code) }
				: { found: "not-a-key-file", keyId: "", secret: "" };
		},
		encryptEntry: async (plain) => ({
			wrappedDek: "w",
			dekIv: "d",
			iv: "i",
			ciphertext: seal(plain).ciphertext,
		}),
		decryptEntries: async (payloads: EncryptedPayload[]) => {
			const key = loaded();
			return payloads.map((p) => opens(p.ciphertext, key));
		},
		encryptWithVek: async (plain) => seal(plain),
		decryptWithVek: async (_iv, ciphertext) => unseal(ciphertext, loaded()),
		openPortableVault: async ({ file, password }) => {
			const slot = file.twoFactor ? both.get(file.twoFactor.payload) : alone.get(file.slotId);
			if (slot?.password !== password) return null;
			if ("secret" in slot && slot.secret !== file.twoFactor?.secret) return null;
			return unseal(file.entriesCiphertext, slot.vek);
		},
		openVaultBackup: async ({ file, password, entries, files }) => {
			const slot = alone.get(file.slotId);
			if (slot?.password !== password) return null;
			return {
				entries: entries.map((e) => opens(e.ciphertext, slot.vek)),
				files: files.map((f) => {
					const fek = opens(f.wrappedFek, slot.vek);
					return fek === null ? null : wrapKey(fek);
				}),
			};
		},
	};
	return { ...(crypto as CryptoAdapter), key: () => vek, sealer };
}
