// What opens a backup: its master password, with a second factor where the vault asks for one, or
// its emergency code. Restore and import share it.

import type { CryptoAdapter } from "../adapters/crypto";
import { portableVaultFile } from "../export/portable-vault";
import { normalizeRecoveryCode } from "../vault/recovery-code";
import {
	hasMasterPassword,
	type SecondFactor,
	SecondFactorError,
	type SecondFactors,
	secondFactorsOf,
	withSecondFactor,
} from "../vault/two-factor";
import { findPasswordSlots, findRecoverySlots, type VaultBlob } from "../vault-format";
import type { PortableVaultBlob } from "../wasm";

export type BackupKey = { password: string; factor?: SecondFactor } | { emergencyCode: string };

/** What a backup can be opened with here. */
export interface BackupAsks {
	password: boolean;
	/** Beside the password; null when that is enough. */
	secondFactors: SecondFactors | null;
	emergencyCode: boolean;
}

export function backupAsks(vault: VaultBlob): BackupAsks {
	return {
		password: hasMasterPassword(vault),
		secondFactors: secondFactorsOf(vault),
		emergencyCode: findRecoverySlots(vault).length > 0,
	};
}

/** What opened it, for whatever has to open it again without asking twice. */
export interface OpenedWith<T> {
	opened: T;
	file: PortableVaultBlob;
	/** The password for `file`: what was typed, or the emergency code as its slot takes it. */
	password: string;
	/** The second factor, already in hand: a security key isn't touched again. */
	held?: SecondFactor;
}

/** Try `key` on a backup through `open`, which answers null for a wrong one, as this does. */
export async function openBackupWith<T>(
	crypto: Pick<CryptoAdapter, "readKeyFile">,
	vault: VaultBlob,
	key: BackupKey,
	open: (file: PortableVaultBlob, password: string) => Promise<T | null>,
): Promise<OpenedWith<T> | null> {
	if ("emergencyCode" in key) {
		const password = normalizeRecoveryCode(key.emergencyCode);
		for (const slot of findRecoverySlots(vault)) {
			// The code's slot has the password slot's shape, and opens the same way.
			const file = portableVaultFile(vault, slot);
			const opened = await open(file, password);
			if (opened !== null) return { opened, file, password };
		}
		return null;
	}
	const { password, factor } = key;
	for (const slot of findPasswordSlots(vault)) {
		const file = portableVaultFile(vault, slot);
		const opened = await open(file, password);
		if (opened !== null) return { opened, file, password };
	}
	const asks = secondFactorsOf(vault);
	if (!asks) return null;
	if (!factor) {
		if (asks.notForAll) throw new SecondFactorError("or-second-factor");
		return null;
	}
	const got = await withSecondFactor(crypto, vault, factor, async (half) => {
		const file = portableVaultFile(vault, null, half);
		const opened = await open(file, password).catch((e: unknown) => {
			// Both halves opened the slot, and its key didn't open the entries.
			throw /aead/.test(String(e)) ? new SecondFactorError("out-of-date") : e;
		});
		return opened === null ? null : { opened, file, password };
	});
	return got && { ...got.opened, held: got.held };
}
