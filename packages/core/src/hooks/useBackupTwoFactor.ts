import { useCallback, useEffect, useMemo, useState } from "react";
import { SecurityKeyError } from "../adapters/security-key";
import { keptSlotsKeyFor } from "../backup/two-factor";
import {
	addBackupFactor,
	type BackupTwoFactorState,
	readBackupTwoFactor,
	removeBackupFactor,
	securityKeysIn,
	turnOffBackupTwoFactor,
	turnOnBackupTwoFactor,
} from "../backup/two-factor-setup";
import { useCan, usePlatform } from "../context/PlatformContext";
import { bytesToBase64 } from "../util/bytes";
import type { VaultReauth } from "../vault/reauth";
import { UNLOCK_RP_ID } from "../vault/reserved-rp";
import { isHeldByBramble } from "../vault/slot-policy";
import type { FactorRecord } from "../vault/two-factor-records";
import { securityKeyParams } from "../vault/two-factor-slot";
import {
	askableRpId,
	backendReachesOnlySecurityKeys,
	createPrfCredential,
} from "../vault/webauthn-ceremony";
import { decodeVaultBlob } from "../vault-format";
import { useSyncedSettings } from "./synced-settings";
import { useFlag } from "./useFlag";
import { useVault } from "./useVault";
import { useVaultCrypto } from "./useVaultCrypto";
import { useVaultRegistry } from "./useVaultRegistry";

/** One request asks for all of them, and a backup has 16 slots. */
const MAX_KEYS = 8;

export interface AddKeyOptions {
	pin?: string;
	newPin?: string;
	signal?: AbortSignal;
}

/** Whether the open vault's backups need a second factor, and changing that. */
export function useBackupTwoFactor() {
	const { storage, backupSlotKeys } = usePlatform();
	const crypto = useVaultCrypto();
	const { activeId } = useVaultRegistry();
	const { reauthorize, hasPasswordSlot, secondFactors } = useVault();
	const { settings, ready, set } = useSyncedSettings();
	const enabled = useFlag("twoFactor");
	const canSecurityKeys = useCan("securityKeys");
	const [state, setState] = useState<BackupTwoFactorState | null>(null);
	const [changes, setChanges] = useState(0);
	const changed = useCallback(() => setChanges((n) => n + 1), []);

	const deps = useMemo(
		() => ({ meta: storage, crypto, keys: backupSlotKeys, set }),
		[storage, crypto, backupSlotKeys, set],
	);

	const readVault = useCallback(
		async () => decodeVaultBlob(await storage.readVaultBlob(activeId ?? undefined)),
		[storage, activeId],
	);

	// The kept slots can change under an open screen: a password change, or an unlock elsewhere.
	useEffect(
		() => (activeId ? storage.subscribeMeta?.(keptSlotsKeyFor(activeId), changed) : undefined),
		[storage, activeId, changed],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: read again when any of these moved.
	useEffect(() => {
		if (!enabled || !ready || !activeId) return setState(null);
		let live = true;
		void readVault()
			.then((vault) => readBackupTwoFactor(deps, activeId, vault, settings))
			.catch(() => null)
			.then((next) => live && setState(next));
		return () => {
			live = false;
		};
	}, [
		enabled,
		ready,
		activeId,
		deps,
		readVault,
		settings,
		changes,
		hasPasswordSlot,
		secondFactors,
	]);

	/** What turning it on takes. `password` is checked before this. */
	const withPassword = useCallback(
		async (password: string) => {
			if (!activeId) throw new Error("no vault is open");
			return { ...deps, password, vaultId: activeId, vault: await readVault() };
		},
		[activeId, deps, readVault],
	);

	const add = useCallback(
		async (password: string, record: FactorRecord, given?: string) => {
			await addBackupFactor(await withPassword(password), settings, record, given);
			changed();
		},
		[withPassword, settings, changed],
	);

	/** Throws, changing nothing, unless `given` (the file's text, or its code) is that very file. */
	const addKeyFile = useCallback(
		async (password: string, code: string, given: string) => {
			await reauthorize({ password });
			await add(password, { kind: "key-file", code, label: "", addedAt: Date.now() }, given);
		},
		[reauthorize, add],
	);

	const factors = state?.factors;
	const addSecurityKey = useCallback(
		async (password: string, label: string, { signal, ...pins }: AddKeyOptions = {}) => {
			// Before the key is asked: a wrong password must not cost two touches.
			await reauthorize({ password });
			signal?.throwIfAborted();
			const { salt, credentialIds } = securityKeysIn(factors ?? []);
			const made = await createPrfCredential(label, {
				kind: "securityKey",
				// Under the shared rpID whatever `securityKeySync` says, or it couldn't open a backup in
				// another app.
				rpId: UNLOCK_RP_ID,
				salt,
				exclude: credentialIds,
				...pins,
			});
			const portable = made.roaming || backendReachesOnlySecurityKeys();
			if (!portable || isHeldByBramble(made.credentialId)) {
				throw new SecurityKeyError("not-portable", "that credential isn't on a security key");
			}
			const params = securityKeyParams({
				credentialId: made.credentialId,
				prfSalt: made.salt,
				pin: made.uv,
				onlyHere: false,
				rpId: UNLOCK_RP_ID,
			});
			await add(password, {
				kind: "security-key",
				params: bytesToBase64(params),
				secret: bytesToBase64(made.hmacSecret),
				label,
				addedAt: Date.now(),
			});
		},
		[reauthorize, factors, add],
	);

	const remove = useCallback(
		async (setting: string) => {
			await removeBackupFactor(deps, setting);
			changed();
		},
		[deps, changed],
	);

	const turnOn = useCallback(
		async (password: string) => {
			await reauthorize({ password });
			await turnOnBackupTwoFactor(await withPassword(password), settings);
			changed();
		},
		[reauthorize, withPassword, settings, changed],
	);

	const turnOff = useCallback(
		async (auth: VaultReauth) => {
			if (!activeId) return;
			await reauthorize(auth);
			await turnOffBackupTwoFactor(deps, activeId);
			changed();
		},
		[activeId, deps, reauthorize, changed],
	);

	const has = (kind: FactorRecord["kind"]) =>
		(factors ?? []).filter((f) => f.record.kind === kind).length;
	return {
		/** Null while it's being read, and where the feature is off. */
		state,
		/** This app reaches security keys under the rpID every other one can ask for. */
		canAddKey:
			canSecurityKeys && askableRpId(UNLOCK_RP_ID) !== undefined && has("security-key") < MAX_KEYS,
		canAddKeyFile: has("key-file") === 0,
		addKeyFile,
		addSecurityKey,
		remove,
		turnOn,
		turnOff,
	};
}
