// Security keys that unlock on every device of a sync group. Each travels as a record in the vault's
// synced settings, and each device writes the records into its own file's slots itself, so every
// change to a file's slots is still made by the device holding its slot mark (vault/slot-mark). A
// slot opens one vault key only, so its record is sealed under that key (vault/sealed-setting): what
// a vault can't open is no key of its. See docs/security-key-sync.md.

export { isRemovedUnlockKey, REMOVED, unlockKeySetting } from "../sync/unlock-key-merge";

import type { SyncedSettings } from "../sync/entries-payload";
import {
	isRemovedUnlockKey,
	isUnlockKeySetting,
	unlockKeySetting,
	unlockKeySlotId,
} from "../sync/unlock-key-merge";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import {
	decodeWebauthnPayload,
	encodeWebauthnPayload,
	MAX_SLOTS,
	SLOT_KIND_WEBAUTHN,
	type Slot,
	type VaultBlob,
	type WebauthnSlot,
} from "../vault-format";
import { z } from "../zod";
import { isUnlockRpId, OLD_UNLOCK_RP_ID } from "./reserved-rp";
import { type Open, openSetting, type Seal, sealSetting } from "./sealed-setting";
import {
	hasTriedWayIn,
	isHeldByBramble,
	removeWebauthnSlot,
	type StoredKeyLabel,
	takesLoneKeys,
	type WebauthnKeyMeta,
} from "./slot-policy";
import { backendReachesOnlySecurityKeys, slotRpId } from "./webauthn-ceremony";

/** The file holds 16 slots and older builds refuse more, so this leaves 8 for each device's own. */
export const MAX_TRAVELLING_KEYS = 8;

const AddedSchema = z.object({
	/** The webauthn slot's payload as the file encodes it, base64. */
	slot: z.string().min(1),
	rpId: z.string().min(1),
	label: z.string(),
	addedAt: z.number(),
	/** The adding device's roster id, for its synced name. */
	addedBy: z.string().optional(),
	/** What the adding device called itself then, for when it has no synced name. */
	addedOn: z.string().optional(),
});
export type UnlockKeyRecord = z.infer<typeof AddedSchema>;

interface AddedKey {
	record: UnlockKeyRecord;
	slot: WebauthnSlot;
}

/** A vault's records of its security keys, by slot id. */
export interface KeyRecords {
	/** The keys that travel now. */
	added: Map<string, AddedKey>;
	/** Written before records were sealed, so nothing says whether the key opens this vault. Its slot
	 * stays where it is and goes nowhere new, until a device it has unlocked writes the record again. */
	unsealed: Map<string, UnlockKeyRecord>;
	removed: Set<string>;
}

export const NO_KEY_RECORDS: KeyRecords = {
	added: new Map(),
	unsealed: new Map(),
	removed: new Set(),
};

/** Null for a record whose slot doesn't decode, or isn't the one its setting names. */
function parseAdded(slotIdB64: string, value: unknown): AddedKey | null {
	const record = AddedSchema.safeParse(value).data;
	const slot = record && slotFromRecord(record);
	return slot && bytesToBase64(slot.slotId) === slotIdB64 ? { record, slot } : null;
}

/** The records in a settings map, read under the vault's key, which has to be loaded. */
export async function readKeyRecords(
	crypto: Open,
	settings: SyncedSettings | undefined,
): Promise<KeyRecords> {
	const names = Object.keys(settings ?? {}).filter(isUnlockKeySetting);
	if (names.length === 0) return NO_KEY_RECORDS;
	const records: KeyRecords = { added: new Map(), unsealed: new Map(), removed: new Set() };
	for (const name of names) {
		const id = unlockKeySlotId(name);
		const { value } = settings![name]!;
		if (isRemovedUnlockKey(value)) {
			records.removed.add(id);
			continue;
		}
		const added = parseAdded(id, await openSetting(crypto, name, value));
		if (added) {
			records.added.set(id, added);
			continue;
		}
		const unsealed = parseAdded(id, value);
		if (unsealed) records.unsealed.set(id, unsealed.record);
	}
	return records;
}

function slotFromRecord(record: UnlockKeyRecord): WebauthnSlot | null {
	try {
		return decodeWebauthnPayload(base64ToBytes(record.slot));
	} catch {
		return null;
	}
}

export function recordFor(
	slot: WebauthnSlot,
	meta: Omit<UnlockKeyRecord, "slot">,
): UnlockKeyRecord {
	return {
		slot: bytesToBase64(encodeWebauthnPayload(slot)),
		rpId: meta.rpId,
		label: meta.label,
		addedAt: meta.addedAt,
		...(meta.addedBy ? { addedBy: meta.addedBy } : {}),
		...(meta.addedOn ? { addedOn: meta.addedOn } : {}),
	};
}

/** The value of a key's setting. The key loaded now has to be the one the slot opens. */
export const sealKeyRecord = (
	crypto: Seal,
	slot: WebauthnSlot,
	meta: Omit<UnlockKeyRecord, "slot">,
) => sealSetting(crypto, unlockKeySetting(bytesToBase64(slot.slotId)), recordFor(slot, meta));

/**
 * Whether a slot of this device's may travel: a security key a roaming authenticator answered,
 * under a shared rpID, read with its PIN, not one Bramble Desktop holds. A label that never
 * recorded what answered counts as roaming only where the backend reaches nothing else.
 */
export function keyTravels(slot: WebauthnSlot, label: StoredKeyLabel | undefined): boolean {
	if (label?.kind !== "securityKey" || label.uv !== true) return false;
	if (isHeldByBramble(slot.credentialId)) return false;
	if (!isUnlockRpId(slotRpId(label))) return false;
	return label.roaming ?? backendReachesOnlySecurityKeys();
}

/** This device's slots that may travel and have no record yet, oldest first, as many as fit. Those with
 * one to seal have their place already. A key from another device that never unlocked here isn't
 * this one's to vouch for. */
export function keysToPublish(
	slots: WebauthnSlot[],
	labels: Record<string, StoredKeyLabel>,
	{ added, unsealed, removed }: KeyRecords,
): WebauthnSlot[] {
	const room = MAX_TRAVELLING_KEYS - added.size - unsealed.size;
	const ours = slots
		.filter((slot) => {
			const id = bytesToBase64(slot.slotId);
			if (added.has(id) || removed.has(id) || labels[id]?.untried) return false;
			return keyTravels(slot, labels[id]);
		})
		.sort(
			(a, b) =>
				(labels[bytesToBase64(a.slotId)]?.addedAt ?? 0) -
				(labels[bytesToBase64(b.slotId)]?.addedAt ?? 0),
		);
	const known = (slot: WebauthnSlot) => unsealed.has(bytesToBase64(slot.slotId));
	return [
		...ours.filter(known),
		...ours.filter((slot) => !known(slot)).slice(0, Math.max(room, 0)),
	];
}

/** The settings to write for `keysToPublish`, by name. A key that travels already keeps where and when
 * it was added; `here` is this device. */
export async function recordsToPublish(
	crypto: Seal,
	slots: WebauthnSlot[],
	labels: Record<string, StoredKeyLabel>,
	records: KeyRecords,
	here: Pick<UnlockKeyRecord, "addedBy" | "addedOn">,
): Promise<Map<string, unknown>> {
	const out = new Map<string, unknown>();
	for (const slot of keysToPublish(slots, labels, records)) {
		const id = bytesToBase64(slot.slotId);
		const { label, addedAt } = labels[id]!;
		const meta = records.unsealed.get(id) ?? {
			rpId: slotRpId(labels[id])!,
			label,
			addedAt,
			...here,
		};
		out.set(unlockKeySetting(id), await sealKeyRecord(crypto, slot, meta));
	}
	return out;
}

/** The label a device keeps for a key that came from another device: unlock reads labels before
 * the vault opens, to ask under the right rpID and with the PIN. */
export function labelForRecord(record: UnlockKeyRecord): StoredKeyLabel {
	return {
		label: record.label,
		addedAt: record.addedAt,
		kind: "securityKey",
		synced: false,
		uv: true,
		rpId: record.rpId,
		roaming: true,
		untried: true,
	};
}

export interface ReconciledKeys {
	blob: VaultBlob;
	/** Slots written into the file. */
	added: string[];
	/** Slots taken out of the file. */
	removed: string[];
	/** Removed elsewhere, but this device's last way in, so left in the file. */
	kept: string[];
	/** Not written: the file has no room. */
	noRoom: string[];
	/** Labels to write: for each key added here, and any travelling slot without one. */
	labels: Record<string, StoredKeyLabel>;
}

/**
 * Bring the file's slots in line with the records. A slot no record names (the password, the
 * emergency code, platform keys, keys that don't travel) is never touched. A removal that would
 * leave the device no way in but its emergency code, only a key Bramble Desktop holds, or only keys
 * from other devices that have never unlocked here, is not applied: the key stays until another way
 * in exists (`removeWebauthnSlot`'s refusals, and `hasTriedWayIn`). Nothing is added to a file with a
 * slot kind this build doesn't know (`takesLoneKeys`).
 */
export function reconcileUnlockKeys(
	blob: VaultBlob,
	{ added, unsealed, removed }: KeyRecords,
	labels: Record<string, StoredKeyLabel>,
): ReconciledKeys {
	const out: ReconciledKeys = {
		blob,
		added: [],
		removed: [],
		kept: [],
		noRoom: [],
		labels: {},
	};
	const inFile = () =>
		new Set(
			out.blob.slots
				.filter((s) => s.kind === SLOT_KIND_WEBAUTHN)
				.map((s) => bytesToBase64((s as WebauthnSlot).slotId)),
		);

	for (const id of [...removed].sort()) {
		if (!inFile().has(id)) continue;
		let next: VaultBlob;
		try {
			next = removeWebauthnSlot(out.blob, base64ToBytes(id));
		} catch {
			out.kept.push(id);
			continue;
		}
		if (!hasTriedWayIn(next, labels, bytesToBase64)) {
			out.kept.push(id);
			continue;
		}
		out.blob = next;
		out.removed.push(id);
	}

	for (const [id, record] of unsealed) {
		if (inFile().has(id) && !labels[id]) out.labels[id] = labelForRecord(record);
	}
	if (!takesLoneKeys(out.blob)) return out;
	const adds = [...added].sort(([, a], [, b]) => a.record.addedAt - b.record.addedAt);
	for (const [id, { record, slot }] of adds) {
		if (inFile().has(id)) {
			if (!labels[id]) out.labels[id] = labelForRecord(record);
			continue;
		}
		if (out.blob.slots.length >= MAX_SLOTS) {
			out.noRoom.push(id);
			continue;
		}
		out.blob = { ...out.blob, slots: [...out.blob.slots, slot] };
		out.added.push(id);
		out.labels[id] = labelForRecord(record);
	}
	return out;
}

/** A joining device's slots: its own, then every key the vault's records say travels, as the
 * first open's reconcile would add them. The labels follow at that open, with no second write. */
export function withTravellingKeys(own: Slot[], records: KeyRecords): Slot[] {
	const blob = { slots: own, entriesIv: new Uint8Array(0), entriesCiphertext: new Uint8Array(0) };
	return reconcileUnlockKeys(blob, records, {}).blob.slots;
}

/** Whether `reconcileUnlockKeys` or `keysToPublish` has anything to do, without reading the file:
 * the open vault's slots and labels are already in memory, and nearly every vault has nothing. */
export function unlockKeysPending(
	slots: WebauthnSlot[],
	labels: Record<string, StoredKeyLabel>,
	records: KeyRecords,
): boolean {
	const here = new Set(slots.map((s) => bytesToBase64(s.slotId)));
	for (const id of records.added.keys()) if (!here.has(id) || !labels[id]) return true;
	for (const id of records.unsealed.keys()) if (here.has(id) && !labels[id]) return true;
	for (const id of records.removed) if (here.has(id)) return true;
	return keysToPublish(slots, labels, records).length > 0;
}

/** What `unlockKeysPending` looked at, as one string: the slots, the labels, the key records, and
 * whether a password slot is there (which lets a kept key go). */
export function unlockKeysState(
	slots: WebauthnSlot[],
	labels: Record<string, StoredKeyLabel>,
	settings: SyncedSettings | undefined,
	hasPassword: boolean,
): string {
	const records = Object.entries(settings ?? {})
		.filter(([key]) => isUnlockKeySetting(key))
		.map(([key, rec]) => [key, rec.hlc.wall, rec.hlc.counter, rec.hlc.node]);
	return JSON.stringify([
		slots.map((s) => bytesToBase64(s.slotId)).sort(),
		Object.entries(labels)
			.map(([id, l]) => [id, l.rpId, l.roaming, l.uv, l.kind, l.untried])
			.sort(),
		records.sort(),
		hasPassword,
	]);
}

/** The settings under a vault key just loaded: without the keys whose slots open the one before, and
 * with what the user removed. */
export async function withKeysThatOpen(
	crypto: Open,
	settings: SyncedSettings | undefined,
): Promise<SyncedSettings | undefined> {
	if (!settings) return settings;
	const { added, removed } = await readKeyRecords(crypto, settings);
	return Object.fromEntries(
		Object.entries(settings).filter(([name]) => {
			const id = unlockKeySlotId(name);
			return !isUnlockKeySetting(name) || added.has(id) || removed.has(id);
		}),
	);
}

/** The key list, with those to add again marked: the ones under the rpID from before the unlock keys
 * had their own. */
export function markOldKeys(
	keys: WebauthnKeyMeta[],
	labels: Record<string, StoredKeyLabel>,
): WebauthnKeyMeta[] {
	return keys.map((key) =>
		slotRpId(labels[key.slotIdB64]) === OLD_UNLOCK_RP_ID ? { ...key, olderKey: true } : key,
	);
}

/**
 * What the key list says about where each key works. A key listed with a removal recorded is one
 * reconcile kept as this device's last way in.
 */
export function describeTravel(
	keys: WebauthnKeyMeta[],
	{ added, unsealed, removed }: KeyRecords,
	labels: Record<string, StoredKeyLabel>,
	ownDeviceId: string | undefined,
): WebauthnKeyMeta[] {
	return keys.map((key) => {
		const record = added.get(key.slotIdB64)?.record ?? unsealed.get(key.slotIdB64);
		if (record) {
			const from = record.addedBy !== ownDeviceId;
			return {
				...key,
				travels: true,
				...(from && record.addedBy ? { addedBy: record.addedBy } : {}),
				...(from && record.addedOn ? { addedOn: record.addedOn } : {}),
			};
		}
		if (removed.has(key.slotIdB64)) return { ...key, keptHere: true };
		// Chrome's security keys from before the shared rpID: they work in Chrome only.
		if (key.kind === "securityKey" && slotRpId(labels[key.slotIdB64]) === undefined) {
			return { ...key, browserOnly: true };
		}
		return key;
	});
}
