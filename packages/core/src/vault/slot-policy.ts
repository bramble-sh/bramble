import {
	MAX_SLOTS,
	type PasswordSlot,
	type RecoverySlot,
	SLOT_KIND_PASSWORD,
	SLOT_KIND_RECOVERY,
	SLOT_KIND_WEBAUTHN,
	type Slot,
	type VaultBlob,
	type WebauthnSlot,
} from "../vault-format";
import { isShared, isUsableTwoFactor } from "./two-factor-slot";
import type { WebauthnKeyKind } from "./webauthn-ceremony";

// Pure slot-mutation policy for unlock methods.
// Invariant B: a vault must always keep at least one primary unlock method
// (password or security key); recovery codes are backups only.

function uint8Equal(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/** Opens the vault by itself, unlike a two-factor slot. */
export function isLoneKey(slot: Slot): boolean {
	return slot.kind === SLOT_KIND_PASSWORD || slot.kind === SLOT_KIND_WEBAUTHN;
}

// recovery codes are not a primary unlock method (invariant B)
function isPrimaryUnlock(slot: Slot): boolean {
	return isLoneKey(slot) || isUsableTwoFactor(slot);
}

// core-rust passkey.rs UNLOCK_CREDENTIAL_ID_PREFIX: Bramble Desktop's AutoFill extension made it.
const HELD_BY_BRAMBLE_PREFIX = [0x42, 0x52, 0x4d, 0x55];

/** A key Bramble Desktop holds can only be used once Bramble is unlocked. */
export function isHeldByBramble(credentialId: Uint8Array): boolean {
	return HELD_BY_BRAMBLE_PREFIX.every((b, i) => credentialId[i] === b);
}

// A way back in that doesn't itself need Bramble unlocked.
function isIndependentUnlock(slot: Slot): boolean {
	if (slot.kind === SLOT_KIND_WEBAUTHN)
		return !isHeldByBramble((slot as WebauthnSlot).credentialId);
	return isPrimaryUnlock(slot);
}

/** Whether a key that opens the vault alone may join the file. Not beside a two-factor slot, nor a
 * kind this build doesn't know, which may be there so that no key does. */
export function takesLoneKeys(blob: VaultBlob): boolean {
	return blob.slots.every((slot) => isLoneKey(slot) || slot.kind === SLOT_KIND_RECOVERY);
}

const HELD_ONLY = "Bramble Desktop holds your only other key. Add a security key or passkey first.";

function withSlotLimit(blob: VaultBlob): VaultBlob {
	if (blob.slots.length > MAX_SLOTS) {
		throw new Error(`This vault already has the maximum number of slots (${MAX_SLOTS}).`);
	}
	return blob;
}

/**
 * A way back in on this device that doesn't itself need Bramble unlocked, and is known to work
 * here: the password, or a key that isn't held by Bramble Desktop and isn't a key from another
 * device that has never unlocked here (`untried`).
 */
export function hasTriedWayIn(
	blob: VaultBlob,
	labels: Record<string, StoredKeyLabel>,
	toB64: (b: Uint8Array) => string,
): boolean {
	return blob.slots.some((slot) => {
		if (slot.kind === SLOT_KIND_PASSWORD) return true;
		if (slot.kind !== SLOT_KIND_WEBAUTHN) return false;
		const key = slot as WebauthnSlot;
		return !isHeldByBramble(key.credentialId) && !labels[toB64(key.slotId)]?.untried;
	});
}

/** Find the registered slot the user tapped, by matching the authenticator `rawId`. */
export function matchSlotByCredentialId(
	slots: WebauthnSlot[],
	rawId: Uint8Array,
): WebauthnSlot | null {
	return slots.find((s) => uint8Equal(s.credentialId, rawId)) ?? null;
}

/** Append a security-key slot. Refuses at the slot ceiling. */
/** Local, non-secret display data for a slot. Kept out of the vault file. */
export interface StoredKeyLabel {
	label: string;
	addedAt: number;
	kind?: WebauthnKeyKind;
	synced?: boolean;
	/** Whether the read behind this slot's secret verified the user (a key's PIN). A key computes
	 * a different secret without it, so unlock asks the same way. Absent on labels written before
	 * this was recorded. See docs/security-keys-desktop-firefox.md, "Keys use their PIN". */
	uv?: boolean;
	/** The rpID the key was added under. Absent on labels from before it was recorded; see
	 * `slotRpId`. */
	rpId?: string;
	/** A roaming authenticator answered and nothing backs the credential up, so the slot can travel
	 * to the vault's other devices. Absent until known. See docs/security-key-sync.md. */
	roaming?: boolean;
	/** The key came from another device and hasn't unlocked here yet, so it doesn't count as this
	 * device's way in: nothing has shown its secret comes out the same here. Cleared by an unlock. */
	untried?: true;
}

export interface WebauthnKeyMeta {
	slotIdB64: string;
	label: string;
	addedAt: number;
	kind: WebauthnKeyKind;
	synced: boolean;
	/** Present (true) only for a key Bramble Desktop's AutoFill extension holds. */
	heldByBramble?: true;
	/** As recorded on its label; absent when unknown. */
	uv?: boolean;
	/** It unlocks on every device of the sync group (docs/security-key-sync.md). */
	travels?: true;
	/** Added on another device: its roster id, and what it called itself then. */
	addedBy?: string;
	addedOn?: string;
	/** Removed on another device, but kept here as this device's last way in. */
	keptHere?: true;
	/** A Chrome security key from before the shared rpID: it unlocks in Chrome only. */
	browserOnly?: true;
	/** Under the rpID from before the unlock keys had their own (`markOldKeys`). */
	olderKey?: true;
	/** From another device, and not yet used to unlock here (StoredKeyLabel.untried). */
	untried?: true;
}

/**
 * Pair each webauthn slot with its locally stored label.
 *
 * Two sources of missing data, both normal and neither an error: entries written before the
 * platform path existed carry no `kind`, and a slot registered on ANOTHER device has no local
 * entry at all, because labels never travel with the vault file. Both fall back to the only
 * kind that used to exist, so an unknown slot reads as a security key rather than claiming to
 * be a synced platform credential it might not be.
 */
export function describeWebauthnKeys(
	slots: { slotId: Uint8Array; credentialId?: Uint8Array }[],
	labels: Record<string, StoredKeyLabel>,
	toB64: (b: Uint8Array) => string,
): WebauthnKeyMeta[] {
	return slots.map((slot) => {
		const slotIdB64 = toB64(slot.slotId);
		const meta = labels[slotIdB64];
		return {
			slotIdB64,
			label: meta?.label ?? "Security key",
			addedAt: meta?.addedAt ?? 0,
			kind: meta?.kind ?? "securityKey",
			synced: meta?.synced ?? false,
			...(slot.credentialId && isHeldByBramble(slot.credentialId)
				? { heldByBramble: true as const }
				: {}),
			...(meta?.uv === undefined ? {} : { uv: meta.uv }),
			...(meta?.untried ? { untried: true as const } : {}),
		};
	});
}

/**
 * How to ask for the keys of an unlock, from how each was added. One prompt serves every key, so
 * only agreement decides; anything unknown or mixed leaves it to the key, as unlock always did.
 */
export function unlockUserVerification(
	slotIdsB64: string[],
	labels: Record<string, StoredKeyLabel>,
): UserVerificationRequirement {
	const recorded = slotIdsB64.map((id) => labels[id]?.uv);
	if (recorded.length === 0 || recorded.includes(undefined)) return "preferred";
	if (recorded.every((uv) => uv)) return "required";
	if (recorded.every((uv) => !uv)) return "discouraged";
	return "preferred";
}

export function addWebauthnSlot(blob: VaultBlob, slot: WebauthnSlot): VaultBlob {
	return withSlotLimit({ ...blob, slots: [...blob.slots, slot] });
}

/** Remove a security-key slot by slotId. Refuses if absent or if it would leave no primary unlock method. */
export function removeWebauthnSlot(blob: VaultBlob, slotId: Uint8Array): VaultBlob {
	const filtered = blob.slots.filter(
		(s) => !(s.kind === SLOT_KIND_WEBAUTHN && uint8Equal((s as WebauthnSlot).slotId, slotId)),
	);
	if (filtered.length === blob.slots.length) {
		throw new Error("Security key not found on this vault.");
	}
	if (!filtered.some(isPrimaryUnlock)) {
		throw new Error(
			"Can't remove the last unlock method. Register another security key or set a master password first.",
		);
	}
	if (!filtered.some(isIndependentUnlock)) throw new Error(HELD_ONLY);
	return { ...blob, slots: filtered };
}

/** Both of these take every password slot for the same person's. */
function refuseShared(blob: VaultBlob): void {
	if (isShared(blob)) throw new Error("This vault opens with more than one master password.");
}

/** Add or re-wrap the password slot (covers first-time enable and password change). */
export function upsertPasswordSlot(blob: VaultBlob, slot: PasswordSlot): VaultBlob {
	refuseShared(blob);
	const others = blob.slots.filter((s) => s.kind !== SLOT_KIND_PASSWORD);
	return withSlotLimit({ ...blob, slots: [...others, slot] });
}

/** Remove the password slot. Refuses if absent or if it would leave no primary unlock method (invariant B). */
export function removePasswordSlot(blob: VaultBlob): VaultBlob {
	refuseShared(blob);
	if (!blob.slots.some((s) => s.kind === SLOT_KIND_PASSWORD)) {
		throw new Error("This vault has no master password to disable.");
	}
	const filtered = blob.slots.filter((s) => s.kind !== SLOT_KIND_PASSWORD);
	if (!filtered.some(isPrimaryUnlock)) {
		throw new Error(
			"Can't disable the master password. Register a security key first so you can still unlock.",
		);
	}
	if (!filtered.some(isIndependentUnlock)) throw new Error(HELD_ONLY);
	return { ...blob, slots: filtered };
}

/** Add or replace the recovery slot (a vault holds at most one). */
export function upsertRecoverySlot(blob: VaultBlob, slot: RecoverySlot): VaultBlob {
	const others = blob.slots.filter((s) => s.kind !== SLOT_KIND_RECOVERY);
	return withSlotLimit({ ...blob, slots: [...others, slot] });
}
