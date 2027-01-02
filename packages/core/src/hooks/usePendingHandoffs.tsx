import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Check, KeyRound, Link2 } from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import { useToast } from "../app/components/ui/toast";
import { usePlatform } from "../context/PlatformContext";
import { planAssociationUpdates } from "../vault/association";
import { planPasskeyPlacement, withPasskey } from "../vault/passkey";
import { planPendingLogins } from "../vault/pending-login";
import { pendingPasskeyToast } from "./pending-passkey-toast";
import { useVault } from "./useVault";
import { useVaultRegistry } from "./useVaultRegistry";

// Every provider handoff, one serial drain: mutations snapshot and persist the whole
// entry list, so two concurrent drains would race and the second write would wipe the
// first.
export function usePendingHandoffs(): void {
	const { shell } = usePlatform();
	const { addEntry, updateEntry, readEntries, isLocked, ready } = useVault();
	const { activeId } = useVaultRegistry();
	const { show } = useToast();
	const latest = useRef({ addEntry, updateEntry, readEntries, activeId, show, isLocked, ready });
	latest.current = { addEntry, updateEntry, readEntries, activeId, show, isLocked, ready };
	const draining = useRef(false);

	const drainFor = useCallback(
		async (vaultId: string) => {
			const drainPasskeys = shell.consumePendingPasskeys;
			if (!drainPasskeys) return;
			// Another vault can take the screen partway, and what was sealed for this one isn't its.
			const onScreen = () => latest.current.activeId === vaultId && !latest.current.isLocked;
			const passkeys = (await drainPasskeys(vaultId)) ?? [];
			for (const [i, pk] of passkeys.entries()) {
				if (!onScreen()) {
					await shell.returnPendingPasskeys?.(vaultId, passkeys.slice(i));
					return;
				}
				const { addEntry, updateEntry, readEntries, show } = latest.current;
				try {
					const placement = planPasskeyPlacement(readEntries(), pk.rpId, pk.rpName, pk);
					let loginName: string;
					let type: "login" | "unlock-key" = "login";
					if (placement.kind === "create") {
						await addEntry(placement.data);
						loginName = placement.data.name;
						type = placement.data.type;
					} else {
						const entry = readEntries().find((e) => e.id === placement.entryId);
						if (entry?.type !== "login") continue;
						const { id: _id, ...data } = entry;
						await updateEntry(placement.entryId, {
							...data,
							passkeys: withPasskey(entry.passkeys, placement.passkey),
						});
						loginName = entry.name;
					}
					show({
						message: pendingPasskeyToast(placement.kind, type, loginName),
						variant: "success",
						icon: KeyRound,
					});
				} catch {
					// Queued again for the next drain: the site already has it as the way in.
					await shell.returnPendingPasskeys?.(vaultId, [pk]).catch(() => {});
				}
			}

			const drainAssociations = shell.consumePendingAssociations;
			if (drainAssociations && onScreen()) {
				const drained = await drainAssociations(vaultId);
				const { updateEntry, readEntries, show } = latest.current;
				const updates = onScreen() ? planAssociationUpdates(readEntries(), vaultId, drained) : [];
				for (const u of updates) {
					try {
						await updateEntry(u.entryId, u.data);
						show({
							message: i18n._(msg`Saved ${u.label} to ${u.entryName}`),
							variant: "success",
							icon: Link2,
						});
					} catch {
						// One failed update drops just its association.
					}
				}
			}

			const peekLogins = shell.peekPendingLogins;
			const removeLogins = shell.removePendingLogins;
			if (peekLogins && removeLogins && onScreen()) {
				const logins = await peekLogins(vaultId);
				if (!onScreen()) return;
				const plan = planPendingLogins(latest.current.readEntries(), logins);
				for (const { key, data } of plan.add) {
					if (!onScreen()) return;
					const { addEntry, show } = latest.current;
					try {
						await addEntry(data);
					} catch {
						// Left queued for the next drain: its password is already on a sign-up form.
						continue;
					}
					// A failed remove is harmless: the next drain finds it saved and only removes it.
					await removeLogins([key]).catch(() => {});
					show({
						message: i18n._(msg`Login saved for ${data.name}`),
						variant: "success",
						icon: Check,
					});
				}
				for (const { key, entryId, password } of plan.update) {
					if (!onScreen()) return;
					const { updateEntry, readEntries, show } = latest.current;
					const entry = readEntries().find((e) => e.id === entryId);
					// Deleted since the plan: the next drain saves it as a new login.
					if (entry?.type !== "login") continue;
					const { id: _id, ...data } = entry;
					try {
						// The old password goes into the login's history (updateEntry).
						await updateEntry(entryId, { ...data, password });
					} catch {
						continue;
					}
					await removeLogins([key]).catch(() => {});
					show({
						message: i18n._(msg`Password updated for ${entry.name}`),
						variant: "success",
						icon: Check,
					});
				}
				if (plan.done.length > 0) await removeLogins(plan.done).catch(() => {});
			}
		},
		[shell],
	);

	const drainNow = useCallback(async () => {
		if (draining.current) return;
		draining.current = true;
		try {
			let vaultId: string | undefined;
			// Again for a vault that took the screen meanwhile.
			while (latest.current.activeId !== vaultId) {
				vaultId = latest.current.activeId;
				if (vaultId && latest.current.ready && !latest.current.isLocked) await drainFor(vaultId);
			}
		} finally {
			draining.current = false;
		}
	}, [drainFor]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: ready/isLocked/activeId are the trigger: an unlock or a switch
	useEffect(() => {
		void drainNow();
	}, [drainNow, ready, isLocked, activeId]);

	useEffect(() => {
		const onVisible = () => {
			if (document.visibilityState === "visible") void drainNow();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => document.removeEventListener("visibilitychange", onVisible);
	}, [drainNow]);
}
