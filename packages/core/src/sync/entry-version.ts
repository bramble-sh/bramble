import type { EncryptedPayload } from "../adapters/crypto";
import type { Hlc } from "./hlc";

/** Identifies one version of an entry: its id plus the stamp it was written with. */
export const entryVersionKey = (e: { id: string; hlc: Hlc }): string =>
	`${e.id}|${e.hlc.wall}|${e.hlc.counter}|${e.hlc.node}`;

/** What opening a version takes: its seal, without its id, stamp or history. */
export const sealOf = (e: EncryptedPayload): EncryptedPayload => ({
	ciphertext: e.ciphertext,
	iv: e.iv,
	wrappedDek: e.wrappedDek,
	dekIv: e.dekIv,
});
