// Whether a vault holds anything anyone could miss. Linking removes a vault only when this is
// true, so it errs towards "not empty". See docs/desktop-link-onboarding.md "What linking does".

import { aliasConfigKeyFor, aliasConfiguredHintKeyFor } from "../aliases/config";
import { backupTargetsKeyFor } from "../backup/config";
import { PREF_ALIAS_PROVIDER } from "../hooks/usePrefs";
import type { SyncedSettings } from "../sync/entries-payload";
import { MAILBOX_ACCOUNT_PREF_KEY, MAILBOX_PREF_KEY } from "../sync/mailbox/config";
import { syncKeyFor } from "../sync/sync-keys";

export interface VaultContents {
	/** Live entries. */
	entryCount: number;
	/** Attachment records, including any whose entry is gone. */
	fileCount: number;
	/** The raw quarantine store (see quarantine.ts): entries set aside are kept forever. */
	quarantineRaw: string | null;
	/** Devices in its sync roster, this one included. */
	rosterDevices: number;
	/** An email alias provider (and its API key) is configured. */
	hasAliasConfig: boolean;
	/** It has a mailbox account, which may be paid for, or a mailbox server of the user's own. */
	hasMailbox: boolean;
	/** Backup targets: their sign-ins live nowhere else, and the backups they made need them. */
	backupTargets: number;
}

/** Unlock methods and recovery codes are not inputs: on an empty vault they protect nothing. */
export function isVaultEmpty(v: VaultContents): boolean {
	return (
		v.entryCount === 0 &&
		v.fileCount === 0 &&
		!holdsQuarantine(v.quarantineRaw) &&
		v.rosterDevices <= 1 &&
		!v.hasAliasConfig &&
		!v.hasMailbox &&
		v.backupTargets === 0
	);
}

/** What turning the mailbox on elsewhere wouldn't bring back: the account number, and a server that
 * isn't Bramble's. */
export function ownMailbox(read: (key: string) => unknown): { account: unknown; server: unknown } {
	const config = read(MAILBOX_PREF_KEY) ?? null;
	return {
		account: read(MAILBOX_ACCOUNT_PREF_KEY) ?? null,
		server: (config as { kind?: unknown } | null)?.kind === "hosted" ? null : config,
	};
}

/** Matches quarantine.ts's parseStore: anything but a missing or empty array counts. */
export function holdsQuarantine(raw: string | null): boolean {
	if (raw === null || raw === "") return false;
	try {
		const parsed: unknown = JSON.parse(raw);
		return !Array.isArray(parsed) || parsed.length > 0;
	} catch {
		return true;
	}
}

/** The storage reads the empty check needs. */
export interface VaultContentsStorage {
	getMeta<T>(key: string): Promise<T | undefined | null>;
	readQuarantine?(vaultId?: string): Promise<string | null>;
}

/** Gather a vault's contents for isVaultEmpty. `entryCount`, `fileCount` and `settings` (its synced
 * ones) come from the open vault. */
export async function readVaultContents(
	storage: VaultContentsStorage,
	vaultId: string,
	entryCount: number,
	fileCount: number,
	settings?: SyncedSettings,
): Promise<VaultContents> {
	const group = await storage.getMeta<{ roster?: { devices?: unknown[] } }>(
		syncKeyFor("sync.group", vaultId),
	);
	const setting = (key: string) => settings?.[key]?.value ?? null;
	const mailbox = ownMailbox(setting);
	// The live config is synced inside the vault; without `settings` the device-local hint says.
	const hint = await storage.getMeta<boolean>(aliasConfiguredHintKeyFor(vaultId));
	const legacy = await storage.getMeta<unknown>(aliasConfigKeyFor(vaultId));
	const targets = await storage.getMeta<unknown[]>(backupTargetsKeyFor(vaultId));
	return {
		entryCount,
		fileCount,
		quarantineRaw: (await storage.readQuarantine?.(vaultId)) ?? null,
		rosterDevices: Math.max(1, group?.roster?.devices?.length ?? 0),
		hasAliasConfig:
			hint === true ||
			(legacy !== undefined && legacy !== null) ||
			setting(PREF_ALIAS_PROVIDER) !== null,
		hasMailbox: mailbox.account !== null || mailbox.server !== null,
		backupTargets: targets?.length ?? 0,
	};
}
