// What an OS credential provider (the iOS AutoFill extension, the macOS one) is handed: the
// logins and passkeys to encrypt under the VEK, and the metadata-only identities the OS lists.
// One builder so both apps mirror the same thing. See docs/macos-credential-provider.md.

import type { CustomFieldData, HostMatchRule, IndexEntry } from "../adapters/autofill";
import type { PasskeyPrfSecrets } from "../adapters/crypto";
import type { PasskeyCredential } from "../hooks/useVault";
import { fullName } from "../identity/names";
import { streetLines } from "../identity/street";
import { bytesToBase64 } from "../util/bytes";
import { findPasswordSlot, type VaultBlob, verifierPrefix } from "../vault-format";
import { isReservedRpId, UNLOCK_RP_ID } from "./reserved-rp";

export interface ProviderCredential {
	recordId: string;
	name: string;
	username: string;
	password: string;
	services: string[];
	hostRules?: (HostMatchRule | null)[];
	subdomainMatch?: string;
	totp?: string;
	/** Its custom fields, for iOS Insert. */
	fields?: ProviderField[];
}

/** One value iOS Insert can put in a text field: `key` says what it is, `label` names a custom one. */
export interface ProviderField {
	key: string;
	value: string;
	label?: string;
}

/** A card or an identity, for iOS Insert. See docs/ios-generate-save-insert.md. */
export interface ProviderItem {
	recordId: string;
	kind: "card" | "identity";
	name: string;
	fields: ProviderField[];
}

export interface QuickTypeIdentity {
	recordId: string;
	username: string;
	service: string;
	/** When the login was last used, in seconds: the OS puts a site's highest first. Absent if never. */
	rank?: number;
}

export interface OneTimeCodeIdentity {
	recordId: string;
	label: string;
	service: string;
	rank?: number;
}

export interface PasskeyIdentity {
	credentialId: string;
	rpId: string;
	userName: string;
	userHandle: string;
}

export interface StoredPasskey extends PasskeyIdentity {
	privateKey: string;
	/** COSE algorithm. Required by the signer: 32 bytes cannot say which primitive owns them. */
	alg: number;
	/** PRF secrets, for the provider's PRF answers (docs/passkey-prf.md). */
	prf?: PasskeyPrfSecrets;
}

export interface SlotPayload {
	saltB64: string;
	slotIdB64: string;
	verifierB64: string;
	wrapIvB64: string;
	wrappedVekB64: string;
	magicVersionB64: string;
}

export interface ProviderMirror {
	/** Encrypted under the VEK before it leaves the app. */
	credentials: ProviderCredential[];
	/** Encrypted under the VEK before it leaves the app; private keys never at rest in clear. */
	passkeys: StoredPasskey[];
	/** Encrypted under the VEK before it leaves the app. */
	items: ProviderItem[];
	identities: QuickTypeIdentity[];
	oneTimeCodeIdentities: OneTimeCodeIdentity[];
	passkeyIdentities: PasskeyIdentity[];
}

const custom = (fields: CustomFieldData[] | undefined): ProviderField[] =>
	(fields ?? []).map((f) => ({ key: "custom", value: f.value, label: f.key }));

/** Only the values that are there. */
function present(
	fields: { key: string; value: string | undefined; label?: string }[],
): ProviderField[] {
	return fields.flatMap((f) => (f.value?.trim() ? [{ ...f, value: f.value }] : []));
}

/** MM/YY, as a card's expiry box takes it. */
function expiry(month: string, year: string): string {
	const m = month.trim();
	const y = year.trim();
	return m && y ? `${m.padStart(2, "0")}/${y.slice(-2)}` : "";
}

function itemOf(e: IndexEntry): ProviderItem | undefined {
	if (e.type === "card") {
		const fields = present([
			{ key: "cardholder", value: e.cardholderName },
			{ key: "number", value: e.number },
			{ key: "expiry", value: expiry(e.expMonth, e.expYear) },
			{ key: "cvv", value: e.cvv },
			...custom(e.customFields),
		]);
		return { recordId: e.id, kind: "card", name: e.name, fields };
	}
	if (e.type === "identity") {
		const fields = present([
			{ key: "name", value: fullName(e.person) },
			{ key: "email", value: e.email },
			{ key: "phone", value: e.phone },
			{ key: "company", value: e.company },
			{ key: "street", value: streetLines(e.address?.street).join(", ") },
			{ key: "city", value: e.address?.city },
			{ key: "region", value: e.address?.region },
			{ key: "postalCode", value: e.address?.postalCode },
			{ key: "country", value: e.address?.country },
			{ key: "birthday", value: e.birthday },
		]);
		return { recordId: e.id, kind: "identity", name: e.name, fields };
	}
	return undefined;
}

function normalizeHost(h: string): string {
	const s = h.trim().toLowerCase();
	return s.startsWith("www.") ? s.slice(4) : s;
}

/**
 * QuickType and one-time-code identities expose a domain and a label in the clear (which also
 * says which sites have 2FA), so they follow the user's opt-in. Passkey identities never do: the
 * OS cannot route a passkey sign-in to a provider it was not told holds one.
 */
export function buildProviderMirror(
	entries: IndexEntry[],
	opts: { quickType: boolean; includeUnlockKeys?: boolean },
): ProviderMirror {
	const credentials: ProviderCredential[] = [];
	const lastUsed = new Map<string, number>();
	const passkeys: StoredPasskey[] = [];
	const items: ProviderItem[] = [];
	const stored = (p: PasskeyCredential): StoredPasskey => ({
		credentialId: p.credentialId,
		rpId: p.rpId,
		userName: p.userName ?? "",
		userHandle: p.userHandle,
		privateKey: p.privateKey,
		alg: p.alg,
		prf: p.prf,
	});
	// A 32-bit integer. The extensions read the list whole, so one number they can't loses it all.
	const readable = (p: PasskeyCredential) => (p.alg | 0) === p.alg;
	for (const e of entries) {
		// Only the macOS AutoFill extension serves the browser extension's own Touch ID key.
		if (e.type === "unlock-key") {
			if (opts.includeUnlockKeys && readable(e.passkey)) passkeys.push(stored(e.passkey));
			continue;
		}
		const item = itemOf(e);
		if (item) {
			if (item.fields.length > 0) items.push(item);
			continue;
		}
		if (e.type !== "login") continue;
		const rank = Math.floor((e.lastUsedAt ?? 0) / 1000);
		if (rank && Number.isSafeInteger(rank)) lastUsed.set(e.id, rank);
		if (e.password) {
			credentials.push({
				recordId: e.id,
				name: e.name,
				username: e.username,
				password: e.password,
				services: e.hostnames,
				...(e.hostRules ? { hostRules: e.hostRules } : {}),
				subdomainMatch: e.subdomainMatch,
				totp: e.totp,
				...(e.customFields?.length ? { fields: present(custom(e.customFields)) } : {}),
			});
		}
		// A login can hold passkeys with no password (a passkey-only account).
		for (const p of e.passkeys ?? []) {
			// Bramble Desktop from before this rpID saved a browser's unlock key as a login's passkey. That
			// browser may have no other way in, so the Mac goes on answering it.
			const unlockKey = opts.includeUnlockKeys && p.rpId === UNLOCK_RP_ID;
			if ((isReservedRpId(p.rpId) && !unlockKey) || !readable(p)) continue;
			passkeys.push(stored(p));
		}
	}
	const hosts = (c: ProviderCredential) =>
		c.services
			.filter((_, i) => {
				const rule = c.hostRules?.[i];
				return rule !== "never" && rule !== "extensionOnly";
			})
			.map(normalizeHost)
			.filter((s) => s.length > 0);
	const ranked = (recordId: string) => {
		const rank = lastUsed.get(recordId);
		return rank === undefined ? {} : { rank };
	};
	const identities = opts.quickType
		? credentials.flatMap((c) =>
				c.username
					? hosts(c).map((service) => ({
							recordId: c.recordId,
							username: c.username,
							service,
							...ranked(c.recordId),
						}))
					: [],
			)
		: [];
	const oneTimeCodeIdentities = opts.quickType
		? credentials.flatMap((c) =>
				c.totp
					? hosts(c).map((service) => ({
							recordId: c.recordId,
							label: c.username || c.name,
							service,
							...ranked(c.recordId),
						}))
					: [],
			)
		: [];
	const passkeyIdentities = passkeys.map((p) => ({
		credentialId: p.credentialId,
		rpId: p.rpId,
		userName: p.userName,
		userHandle: p.userHandle,
	}));
	return { credentials, passkeys, items, identities, oneTimeCodeIdentities, passkeyIdentities };
}

/** The password slot, so the provider can unlock with the master password. Not secret. */
export function passwordSlotPayload(blob: VaultBlob): SlotPayload | undefined {
	const slot = findPasswordSlot(blob);
	if (!slot) return undefined;
	return {
		saltB64: bytesToBase64(slot.salt),
		slotIdB64: bytesToBase64(slot.slotId),
		verifierB64: bytesToBase64(slot.verifier),
		wrapIvB64: bytesToBase64(slot.wrapIv),
		wrappedVekB64: bytesToBase64(slot.wrappedVek),
		magicVersionB64: bytesToBase64(verifierPrefix()),
	};
}
