import { useLingui } from "@lingui/react/macro";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useSyncedSettings } from "../../hooks/synced-settings";
import { useVault, useVaultActions } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { formatHlc } from "../../sync/hlc";
import { type Carry, collectCarry, placeCarry } from "../../vault/combine-into";
import {
	allLanded,
	type MoveOut,
	openMoveOut,
	parseLanded,
	removable,
	sealMoveOut,
	TRANSFER_LANDED_KEY,
	TRANSFER_OUT_KEY,
} from "../../vault/transfer";
import { displayLabel } from "../../vault/vault-registry";
import { useToast } from "../components/ui/toast";
import { lockMayGoAhead } from "../entry-save";

/** A move or copy waiting for the vault it goes to to be unlocked. */
export interface PendingTransfer {
	id: string;
	from: string;
	into: string;
	/** Copy: nothing leaves the source. */
	keep: boolean;
}

interface VaultTransferApi {
	pending: PendingTransfer | null;
	/** Carry these entries out of the open vault and switch to `into`, which takes them once
	 * unlocked. */
	start(opts: { ids: readonly string[]; into: string; keep: boolean }): Promise<void>;
	/** Give up on the waiting move, and go back to the vault it came from. */
	cancel(): void;
}

const VaultTransferContext = createContext<VaultTransferApi>({
	pending: null,
	start: async () => {},
	cancel: () => {},
});

export const useVaultTransfer = () => useContext(VaultTransferContext);

/**
 * Moves and copies between vaults, which take two unlocks because one vault's key is held at a
 * time. The carry waits here, above the router, while the target is unlocked. A move's source
 * deletes what moved the next time it is open, once the target has said it holds every entry.
 * See docs/multiple-vaults.md "Moving and copying entries between vaults".
 */
export function VaultTransferProvider({ children }: { children: ReactNode }) {
	const { storage, crypto, files } = usePlatform();
	const { activeId, vaults, selectVault } = useVaultRegistry();
	const { isLocked, conflicts } = useVault();
	const actions = useVaultActions();
	const synced = useSyncedSettings();
	const toast = useToast();
	const { t } = useLingui();
	const [pending, setPending] = useState<PendingTransfer | null>(null);
	// `armed` once the source is locked: until then the vault open is the one the carry left.
	const carried = useRef<{ pending: PendingTransfer; carry: Carry; armed: boolean } | null>(null);
	const busy = useRef(false);
	const settledFor = useRef<string | null>(null);
	const vaultsRef = useRef(vaults);
	vaultsRef.current = vaults;

	const nameOf = useCallback((id: string) => {
		const list = vaultsRef.current;
		const i = list.findIndex((v) => v.id === id);
		return i < 0 ? "" : displayLabel(list[i]!, i);
	}, []);
	const vaultCrypto = useCallback((id: string) => crypto.withVault?.(id) ?? crypto, [crypto]);

	const drop = useCallback(() => {
		carried.current = null;
		setPending(null);
	}, []);

	const start = useCallback<VaultTransferApi["start"]>(
		async ({ ids, into, keep }) => {
			const from = activeId;
			if (!from || into === from) return;
			// Before reading: a save still running may be of an entry being carried.
			if (!(await lockMayGoAhead())) throw new Error();
			const disk = await actions.readOpenVaultFromDisk();
			const wanted = new Set(ids);
			const entries = disk.entries.filter((e) => wanted.has(e.id));
			const records = disk.files.filter((r) => r.entryId !== undefined && wanted.has(r.entryId));
			const carry = await collectCarry(entries, records, files?.forVault(from) ?? null);
			const id = globalThis.crypto.randomUUID();
			if (!keep) {
				// An entry in a conflict is copied but never deleted: the delete would take its other
				// versions with it.
				const moving: MoveOut = {
					id,
					into,
					entries: entries.flatMap((e) => {
						const hlc = disk.stamps.get(e.id);
						return hlc && !conflicts.has(e.id) ? [{ id: e.id, hlc: formatHlc(hlc) }] : [];
					}),
				};
				const c = vaultCrypto(from);
				const earlier = await openMoveOut(await storage.getMeta(TRANSFER_OUT_KEY(from)), c);
				await storage.setMeta(
					TRANSFER_OUT_KEY(from),
					await sealMoveOut([...(earlier ?? []), moving], c),
				);
			}
			const next = { id, from, into, keep };
			const waiting = { pending: next, carry, armed: false };
			carried.current = waiting;
			setPending(next);
			try {
				await actions.switchVault(into);
			} catch (e) {
				drop();
				throw e;
			}
			waiting.armed = true;
			setPending({ ...next });
		},
		[activeId, actions, files, conflicts, storage, vaultCrypto, drop],
	);

	const cancel = useCallback(() => {
		const from = carried.current?.pending.from;
		drop();
		if (from) selectVault(from);
	}, [drop, selectVault]);

	/** Finish this vault's own landed moves out: false when its list couldn't be read, kept for
	 * the next open. */
	const settle = useCallback(
		async (vaultId: string): Promise<boolean> => {
			const raw = await storage.getMeta(TRANSFER_OUT_KEY(vaultId));
			if (raw == null) return true;
			const moves = await openMoveOut(raw, vaultCrypto(vaultId));
			if (moves === null) return false;
			const landed = parseLanded(await storage.getMeta(TRANSFER_LANDED_KEY(vaultId)));
			// With the vault holding the copy gone from this device, this is the only copy again.
			const reachable = moves.filter((m) => vaultsRef.current.some((v) => v.id === m.into));
			const disk = await actions.readOpenVaultFromDisk();
			const expected = removable(reachable, landed, disk.stamps);
			if (expected.size > 0) await actions.deleteEntriesIfUnchanged(expected);
			await storage.removeMeta(TRANSFER_OUT_KEY(vaultId));
			await storage.removeMeta(TRANSFER_LANDED_KEY(vaultId));
			return true;
		},
		[storage, vaultCrypto, actions],
	);

	/** Place a carry in the open vault, check its disk holds every entry, then say so. */
	const place = useCallback(
		async (move: PendingTransfer, carry: Carry) => {
			const into = nameOf(move.into);
			const from = nameOf(move.from);
			const placed = placeCarry(actions.readEntries(), carry);
			// The user picked these, so look-alikes come too rather than wait for a question.
			const items = [...placed.items, ...placed.heldBack.items];
			const attachments = [...placed.attachments, ...placed.heldBack.attachments];
			if (items.length || attachments.length || placed.matched.length) {
				await actions.importEntries(items, attachments, {
					ownVault: true,
					matched: placed.matched,
				});
			}
			const disk = await actions.readOpenVaultFromDisk();
			const whole =
				allLanded(disk.entries, carry.items) && carry.uncarried === 0 && placed.tagsLeftOver === 0;
			if (move.keep) {
				toast.show(
					carry.uncarried > 0
						? {
								message: t`Copied to ${into}. Attachments stayed in ${from}.`,
								variant: "info",
								durationMs: 8000,
							}
						: { message: t`Copied to ${into}`, variant: "success" },
				);
			} else if (whole) {
				const key = TRANSFER_LANDED_KEY(move.from);
				await storage.setMeta(key, [...parseLanded(await storage.getMeta(key)), move.id]);
				toast.show({ message: t`Moved to ${into}`, variant: "success" });
			} else {
				toast.show({
					message:
						carry.uncarried > 0
							? t`Copied to ${into}, without attachments. Everything is still in ${from}.`
							: t`Copied to ${into}. They're still in ${from} too.`,
					variant: "info",
					durationMs: 8000,
				});
			}
		},
		[actions, storage, toast, nameOf, t],
	);

	useEffect(() => {
		if (isLocked) settledFor.current = null;
	}, [isLocked]);

	// Each vault, once open: first its own moves out, then any carry into it, in that order, so a
	// carry never folds into an entry a landed move is about to delete (moving one straight back).
	// biome-ignore lint/correctness/useExhaustiveDependencies: pending re-runs this once the carry is armed
	useEffect(() => {
		if (isLocked || !synced.ready || !activeId || busy.current) return;
		const armed = carried.current?.armed ? carried.current : null;
		if (armed && armed.pending.into !== activeId) drop();
		const waiting = armed?.pending.into === activeId ? armed : null;
		const needsSettle = settledFor.current !== activeId;
		if (!needsSettle && !waiting) return;
		busy.current = true;
		settledFor.current = activeId;
		const vaultId = activeId;
		void (async () => {
			const settled = needsSettle
				? await settle(vaultId).catch((e) => {
						console.warn("[transfer] finishing a move out of this vault failed:", e);
						return false;
					})
				: true;
			if (!waiting) return;
			const { pending: move, carry } = waiting;
			try {
				if (!settled) throw new Error("this vault's own moves didn't finish");
				await place(move, carry);
			} catch {
				toast.show({
					message: move.keep
						? t`These didn't copy to ${nameOf(move.into)}.`
						: t`These didn't move. They're still in ${nameOf(move.from)}.`,
					variant: "error",
				});
			} finally {
				if (carried.current === waiting) drop();
			}
		})().finally(() => {
			busy.current = false;
		});
	}, [pending, activeId, isLocked, synced.ready, settle, place, drop, toast, nameOf, t]);

	const value = useMemo(() => ({ pending, start, cancel }), [pending, start, cancel]);
	return <VaultTransferContext.Provider value={value}>{children}</VaultTransferContext.Provider>;
}
