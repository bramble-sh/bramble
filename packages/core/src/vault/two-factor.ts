// A vault whose master password opens it only together with a second factor: asking for that factor,
// and the rules for the slots that hold it. React and storage stay out; useVault and the
// command-line app both open vaults through this. See vault/two-factor-slot.ts for the slots.

import type { CryptoAdapter } from "../adapters/crypto";
import { portableVaultFile } from "../export/portable-vault";
import { base64ToBytes, bytesToBase64, sameBytes } from "../util/bytes";
import {
	findPasswordSlot,
	findPasswordSlots,
	type PasswordSlot,
	type RecoverySlot,
	SLOT_KIND_TWO_FACTOR,
	type Slot,
	type VaultBlob,
	verifierPrefix,
} from "../vault-format";
import { type VaultBuildCrypto, wrapPasswordSlot } from "./build-vault";
import { loadedKeyFits } from "./entries-blob";
import { isLoneKey, upsertPasswordSlot } from "./slot-policy";
import {
	changeTwoFactorSlots,
	type Factor,
	findTwoFactorSlots,
	isShared,
	isTwoFactor,
	isUsableTwoFactor,
	type TwoFactorSlot,
	twoFactorPayloads,
} from "./two-factor-slot";
import { askableRpId, getPrfSecretAcrossRpIds, unlockRpIdOrder } from "./webauthn-ceremony";

type Core = Pick<
	CryptoAdapter,
	"verifyPasswordSlot" | "verifyTwoFactorPassword" | "rewrapTwoFactorSlots"
>;

/** A second factor, as the person gives it, or as an earlier step already got it. */
export type SecondFactor =
	| { kind: "key-file"; text: string }
	| { kind: "security-key"; pin?: string }
	| { kind: "held"; payloadB64: string; secretB64: string };

/** The second factors this app can ask for. Neither: only the emergency code, or another device. */
export interface SecondFactors {
	keyFile: boolean;
	securityKey: boolean;
	/** Several people open this vault, and some of them with their master password only. */
	notForAll?: true;
}

export type SecondFactorProblem =
	/** The vault asks for one, and none was given. */
	| "needed"
	/** No password opened it without one. It may be wrong, or be one that needs its second factor. */
	| "or-second-factor"
	| "not-a-key-file"
	| "newer-key-file"
	| "other-key-file"
	| "other-key"
	/** No security key answered, or its prompt was closed. */
	| "no-key-answered"
	/** Both halves were right and the slot still doesn't open. */
	| "damaged-slot"
	/** It holds a key the vault no longer uses. */
	| "out-of-date"
	/** No slot here can tell whether the master password is right. */
	| "cannot-check"
	/** A slot can't be made again for a new password. Nothing was changed. */
	| "left-behind"
	/** This version doesn't do that to a two-factor vault. Nothing was changed. */
	| "needs-update"
	/** Nor to a vault that several people open. */
	| "several-people";

/** Why a second factor, or something asked of a two-factor vault, was turned down. Never a wrong
 * password: that is a plain "no". `useSecondFactorMessage` words it. */
export class SecondFactorError extends Error {
	constructor(
		readonly reason: SecondFactorProblem,
		message = `second factor refused: ${reason}`,
	) {
		super(message);
		this.name = "SecondFactorError";
	}
}

type KeySlot = TwoFactorSlot & { factor: Extract<Factor, { kind: "security-key" }> };

/** The slots whose security key can be asked for here. Never under an rpID only the file names. */
function askableKeys(slots: TwoFactorSlot[]): KeySlot[] {
	return slots.filter(
		(s): s is KeySlot =>
			s.factor.kind === "security-key" && askableRpId(s.factor.rpId) !== undefined,
	);
}

/** What the vault asks for beside its master password. Null when it asks for nothing: it has no
 * two-factor slot, or an older Bramble put a password back that opens it alone. */
export function secondFactorsOf(blob: VaultBlob): SecondFactors | null {
	const alone = findPasswordSlots(blob).length > 0;
	if ((alone && !isShared(blob)) || twoFactorPayloads(blob).length === 0) return null;
	const slots = findTwoFactorSlots(blob);
	return {
		keyFile: slots.some((s) => s.factor.kind === "key-file"),
		securityKey: askableKeys(slots).length > 0,
		...(alone ? { notForAll: true } : {}),
	};
}

/** Whether a master password is part of any way in. */
export function hasMasterPassword(blob: VaultBlob): boolean {
	return findPasswordSlot(blob) !== null || findTwoFactorSlots(blob).length > 0;
}

/** What names the vault's password and key together: new when either is. The password slot's id, or
 * the salt every two-factor slot of one password shares. None where several people have one each. */
export function masterPasswordId(blob: VaultBlob): string | undefined {
	if (isShared(blob)) return undefined;
	const id = findPasswordSlot(blob)?.slotId ?? findTwoFactorSlots(blob)[0]?.salt;
	return id && bytesToBase64(id);
}

/** Whether one tap answers for both slots. */
const sameKey = (a: KeySlot, b: KeySlot): boolean =>
	sameBytes(a.factor.credentialId, b.factor.credentialId) &&
	sameBytes(a.factor.prfSalt, b.factor.prfSalt) &&
	a.factor.pin === b.factor.pin;

/** One prompt for every key, asked the way they were added: a key's secret differs with its PIN. */
async function tapKey(slots: KeySlot[], pin: string | undefined) {
	const verify = (keys: KeySlot[]) =>
		keys.every((s) => s.factor.pin)
			? "required"
			: keys.some((s) => s.factor.pin)
				? "preferred"
				: "discouraged";
	const ask = (keys: KeySlot[], rpIds: (string | undefined)[]) =>
		getPrfSecretAcrossRpIds(
			// Two people can have the same key. It's asked for once.
			keys
				.filter((s, i) => keys.findIndex((other) => sameKey(other, s)) === i)
				.map((s) => ({ credentialId: s.factor.credentialId, salt: s.factor.prfSalt })),
			keys[0]!.factor.prfSalt,
			rpIds,
			verify(keys),
			pin,
		).catch((e: unknown) => {
			// Its own words offer the master password instead, which isn't enough here.
			if ((e as { cause?: { name?: string } })?.cause?.name !== "NotAllowedError") throw e;
			throw new SecondFactorError("no-key-answered");
		});
	const first = await ask(
		slots,
		unlockRpIdOrder(slots.map((s) => askableRpId(s.factor.rpId)?.rpId)),
	);
	const slot = slots.find((s) => sameBytes(s.factor.credentialId, first.rawId));
	if (!slot) throw new SecondFactorError("other-key");
	const alone = async () => ({ slot, secret: (await ask([slot], [first.rpId])).hmacSecret });
	return {
		// Asked together with a key that was added the other way, it may have answered without its PIN.
		...(first.uv === slot.factor.pin ? { slot, secret: first.hmacSecret } : await alone()),
		// A key takes one salt per request, and iOS has given the one that answered another key's
		// (#387). Asked for alone, it can only use its own.
		alone: slots.some((s) => !sameBytes(s.factor.prfSalt, slot.factor.prfSalt)) ? alone : null,
	};
}

/**
 * Get the second factor and hand it to `open` with the slot it belongs to. `open` answers null when
 * the two halves don't open the slot, and so does this: which half was wrong can't be told. It is
 * called once for each person who has that key or key file, all but the first time with `sameTry`.
 */
export async function withSecondFactor<T>(
	crypto: Pick<CryptoAdapter, "readKeyFile">,
	blob: VaultBlob,
	factor: SecondFactor,
	open: (
		slot: { payloadB64: string; secretB64: string },
		opts: { sameTry: boolean },
	) => Promise<T | null>,
): Promise<{ slot: TwoFactorSlot; opened: T; held: SecondFactor } | null> {
	const slots = findTwoFactorSlots(blob);
	let sameTry = false;
	const attempt = async (theirs: TwoFactorSlot[], secretB64: string) => {
		for (const slot of theirs) {
			const half = { payloadB64: bytesToBase64(slot.payload), secretB64 };
			const opened = await open(half, { sameTry }).catch((e: unknown) => {
				if (/slot is damaged/.test(String(e))) throw new SecondFactorError("damaged-slot");
				throw e;
			});
			if (opened !== null) return { slot, opened, held: { kind: "held" as const, ...half } };
			sameTry = true;
		}
		return null;
	};

	if (factor.kind === "held") {
		const slot = slots.find((s) => bytesToBase64(s.payload) === factor.payloadB64);
		if (!slot) throw new SecondFactorError("needed");
		return attempt([slot], factor.secretB64);
	}

	if (factor.kind === "key-file") {
		const file = await crypto.readKeyFile(factor.text);
		if (file.found !== "ok") {
			throw new SecondFactorError(file.found === "newer" ? "newer-key-file" : "not-a-key-file");
		}
		const theirs = slots.filter(
			(s) => s.factor.kind === "key-file" && s.factor.keyId === file.keyId,
		);
		// Said before the password is tried, or a mixed-up file would read as a wrong password.
		if (theirs.length === 0) throw new SecondFactorError("other-key-file");
		return attempt(theirs, file.secret);
	}

	const keys = askableKeys(slots);
	if (keys.length === 0) throw new SecondFactorError("other-key");
	const tapped = await tapKey(keys, factor.pin);
	const theirs = keys.filter((s) => sameKey(s, tapped.slot));
	const first = await attempt(theirs, bytesToBase64(tapped.secret));
	if (first || !tapped.alone) return first;
	return attempt(theirs, bytesToBase64((await tapped.alone()).secret));
}

function verifyAlone(
	crypto: Pick<Core, "verifyPasswordSlot">,
	slot: PasswordSlot | RecoverySlot,
	password: string,
) {
	return crypto.verifyPasswordSlot({
		password,
		saltB64: bytesToBase64(slot.salt),
		slotIdB64: bytesToBase64(slot.slotId),
		verifierB64: bytesToBase64(slot.verifier),
		magicVersion: verifierPrefix(),
	});
}

/** Whether `secret` opens this file through a password's or an emergency code's slot. The slot is
 * opened: its verifier says nothing about the key in it. The loaded key plays no part. */
export async function slotOpens(
	crypto: Pick<CryptoAdapter, "openPortableVault" | "verifyPasswordSlot">,
	blob: VaultBlob,
	slot: PasswordSlot | RecoverySlot,
	secret: string,
): Promise<boolean> {
	// A vault that never held an entry has nothing to open.
	if (blob.entriesCiphertext.length === 0 || !crypto.openPortableVault) {
		return verifyAlone(crypto, slot, secret);
	}
	const opened = await crypto
		.openPortableVault({
			file: portableVaultFile(blob, slot),
			password: secret,
			magicVersion: verifierPrefix(),
		})
		.catch((e: unknown) => {
			// It holds another key than the file's.
			if (/aead/.test(String(e))) return null;
			throw e;
		});
	return opened !== null;
}

/** Whether `password` is the vault's, or one of them where several people open it. Null when nothing
 * here can tell. The vault has to be open for a password that only works with a second factor. */
export async function checkMasterPassword(
	crypto: Pick<Core, "verifyPasswordSlot" | "verifyTwoFactorPassword">,
	blob: VaultBlob,
	password: string,
): Promise<boolean | null> {
	const shared = isShared(blob);
	for (const slot of findPasswordSlots(blob)) {
		const matches = await verifyAlone(crypto, slot, password);
		if (matches || !shared) return matches;
	}
	// By salt, which every slot of one password shares: one answer is enough for each.
	const answers = new Map<string, boolean | null>();
	for (const { salt, payload } of findTwoFactorSlots(blob)) {
		const id = bytesToBase64(salt);
		if (answers.get(id) === false) continue;
		const matches = await crypto.verifyTwoFactorPassword(password, bytesToBase64(payload));
		if (matches || (matches === false && !shared)) return matches;
		answers.set(id, matches);
	}
	const unread = blob.slots.some((slot) => isTwoFactor(slot) && !isUsableTwoFactor(slot));
	return !shared || unread || [...answers.values()].includes(null) ? null : false;
}

/** Whether every slot that takes a password takes this one and opens the file, its second factor
 * aside. For a file about to be written. */
export async function everySlotOpens(
	crypto: Pick<
		CryptoAdapter,
		"openPortableVault" | "verifyPasswordSlot" | "verifyTwoFactorPassword" | "decryptWithVek"
	>,
	blob: VaultBlob,
	password: string,
): Promise<boolean> {
	const alone = findPasswordSlot(blob);
	const payloads = twoFactorPayloads(blob);
	if (!alone && payloads.length === 0) return false;
	if (alone && !(await slotOpens(crypto, blob, alone, password))) return false;
	// Without its factor, one can only be held to the loaded key, so that has to be the file's.
	if (payloads.length > 0 && !(await loadedKeyFits(crypto, blob))) return false;
	for (const payload of payloads) {
		if ((await crypto.verifyTwoFactorPassword(password, bytesToBase64(payload))) !== true) {
			return false;
		}
	}
	return true;
}

/** `blob` with some of its two-factor slots replaced, or dropped where the replacement is null. */
function replaceTwoFactor(blob: VaultBlob, next: Map<string, string | null>): VaultBlob {
	const slots = blob.slots.flatMap((slot): Slot[] => {
		if (!isTwoFactor(slot)) return [slot];
		const payload = changeTwoFactorSlots(slot.payload, (p) => {
			const to = next.get(bytesToBase64(p));
			if (to === undefined) return p;
			return to === null ? null : base64ToBytes(to);
		});
		return payload ? [{ kind: SLOT_KIND_TWO_FACTOR, payload }] : [];
	});
	return { ...blob, slots };
}

export interface NewPasswordSlots {
	/** The vault's `masterPasswordId` once they are in. */
	id: string;
	/** `blob` with them in. Throws if its two-factor slots aren't the ones these replace. */
	apply(blob: VaultBlob): VaultBlob;
}

/**
 * Every slot the master password is part of, made again for a new one. All of them or none: a slot
 * left behind would go on opening with the old password.
 */
export async function slotsForNewPassword(
	crypto: Pick<CryptoAdapter, "rewrapTwoFactorSlots"> & VaultBuildCrypto,
	before: VaultBlob,
	password: string,
): Promise<NewPasswordSlots> {
	if (isShared(before)) throw new SecondFactorError("several-people");
	const payloads = twoFactorPayloads(before).map(bytesToBase64);
	const alone =
		payloads.length === 0 || findPasswordSlot(before)
			? await wrapPasswordSlot(crypto, password)
			: null;
	const made = payloads.length > 0 ? await crypto.rewrapTwoFactorSlots(password, payloads) : [];
	if (made.length !== payloads.length || made.includes(null))
		throw new SecondFactorError("left-behind");
	const next = new Map(payloads.map((payload, i) => [payload, made[i]!]));
	const apply = (blob: VaultBlob) => {
		const now = twoFactorPayloads(blob).map(bytesToBase64);
		if (now.length !== next.size || !now.every((p) => next.has(p))) {
			throw new Error("the vault's two-factor slots changed meanwhile");
		}
		const moved = replaceTwoFactor(blob, next);
		return alone ? upsertPasswordSlot(moved, alone) : moved;
	};
	const id = masterPasswordId(apply(before));
	if (id === undefined) throw new SecondFactorError("left-behind");
	return { id, apply };
}

/** A change an unlock made to the file's slots, which the app says. */
export type SlotChange =
	/** Slots that held a key the vault no longer uses are gone. */
	| "out-of-date-removed"
	/** Slots an older Bramble left on the old password take the current one. */
	| "moved-to-password"
	/** Ways in that skipped the second factor, put back by an older Bramble, are gone. */
	| "lone-removed";

export interface UnlockedWith {
	/** Typed for this unlock. */
	password?: string;
	/** The two-factor slot that opened the vault. */
	slot?: TwoFactorSlot;
	/** Payloads whose key didn't open this vault when it was tried. */
	outOfDate: ReadonlySet<string>;
}

/** An unlock runs Argon2 for at most this many salts beyond its own. */
const MAX_OTHER_SALTS = 4;

/**
 * What an unlock has just proved about the file's other slots. Null when they are as they should
 * be, which costs nothing. `apply` goes to a fresh read of the file.
 */
export async function tidySlots(
	crypto: Pick<Core, "verifyTwoFactorPassword" | "rewrapTwoFactorSlots">,
	blob: VaultBlob,
	{ password, slot: openedBy, outOfDate }: UnlockedWith,
): Promise<{ changes: SlotChange[]; apply(blob: VaultBlob): VaultBlob } | null> {
	const changes: SlotChange[] = [];
	const next = new Map<string, string | null>();

	for (const payload of twoFactorPayloads(blob).map(bytesToBase64)) {
		if (!outOfDate.has(payload)) continue;
		// Damaged entries fail an unlock too. The vault's own key opens a slot made for it, whatever
		// the password, and then the slot stays.
		if ((await crypto.verifyTwoFactorPassword(password ?? "", payload)) === null) {
			next.set(payload, null);
		}
	}
	if (next.size > 0) changes.push("out-of-date-removed");

	// Another salt, or a password slot, is a leftover only where one person's password opens the file.
	const shared = isShared(blob);
	if (password !== undefined && !shared) {
		const bySalt = new Map<string, string[]>();
		for (const { salt, payload } of findTwoFactorSlots(blob)) {
			const p = bytesToBase64(payload);
			if (next.has(p) || (openedBy && sameBytes(salt, openedBy.salt))) continue;
			const id = bytesToBase64(salt);
			bySalt.set(id, [...(bySalt.get(id) ?? []), p]);
		}
		const old: string[] = [];
		for (const payloads of [...bySalt.values()].slice(0, MAX_OTHER_SALTS)) {
			// Null is no proof: this key didn't seal it, and the slot may still open.
			if ((await crypto.verifyTwoFactorPassword(password, payloads[0]!)) === false) {
				old.push(...payloads);
			}
		}
		if (old.length > 0) {
			const made = await crypto.rewrapTwoFactorSlots(password, old);
			old.forEach((payload, i) => {
				if (made[i]) next.set(payload, made[i]);
			});
			if (made.some(Boolean)) changes.push("moved-to-password");
		}
	}

	const dropAlone = !shared && openedBy !== undefined && blob.slots.some(isLoneKey);
	if (dropAlone) changes.push("lone-removed");

	if (changes.length === 0) return null;
	return {
		changes,
		apply(now) {
			const tidied = replaceTwoFactor(now, next);
			// The slot that proved both halves work has to still be there.
			const proved = tidied.slots.some(
				(s) => isTwoFactor(s) && openedBy && sameBytes(s.payload, openedBy.payload),
			);
			const slots = dropAlone && proved ? tidied.slots.filter((s) => !isLoneKey(s)) : tidied.slots;
			return slots.length > 0 ? { ...tidied, slots } : now;
		},
	};
}
