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
import { useCan, usePlatform } from "../../context/PlatformContext";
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

interface TransferRequest {
	ids: readonly string[];
	into: string;
	keep: boolean;
}

/** A move picked in the toolbar popup, for the window it opened to carry out. */
export interface HandedTransfer extends TransferRequest {
	from: string;
}

/** The move a window was opened to carry out, or null when it was opened for something else. */
export function handedTransfer(draft: unknown): HandedTransfer | null {
	return (draft as { transfer?: HandedTransfer } | null | undefined)?.transfer ?? null;
}

interface VaultTransferApi {
	pending: PendingTransfer | null;
	/** Carry these entries out of the open vault and switch to `into`, which takes them once
	 * unlocked. The toolbar popup hands this to a window, since closing would lose the carry. */
	start(opts: TransferRequest): Promise<void>;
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
 * Moves and copies between vaults. The one they go to may need unlocking first, so the carry waits
 * here, above the router, until it's open. A move's source
 * deletes what moved the next time it is open, once the target has said it holds every entry.
 * See docs/multiple-vaults.md "Moving and copying entries between vaults".
 */
export function VaultTransferProvider({
	handed = null,
	children,
}: {
	handed?: HandedTransfer | null;
	children: ReactNode;
}) {
	const { storage, crypto, files, shell } = usePlatform();
	const canPopOut = useCan("popOut");
	const { activeId, vaults } = useVaultRegistry();
	const { isLocked, conflicts } = useVault();
	const actions = useVaultActions();
	const synced = useSyncedSettings();
	const toast = useToast();
	const { t } = useLingui();
	// `armed` once the switch has been asked for: until then the vault on screen is the one the carry
	// left. State, so an effect that runs late can't pair it with a vault from an earlier render.
	const [pending, setPending] = useState<(PendingTransfer & { armed: boolean }) | null>(null);
	const carried = useRef<{ pending: PendingTransfer; carry: Carry } | null>(null);
	const handedRef = useRef(handed);
	const busy = useRef(false);
	// Set when a run found another still going: that one starts the next as it ends.
	const waitingRun = useRef(false);
	const [run, setRun] = useState(0);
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
			if (canPopOut && !shell.isDetached()) {
				const transfer: HandedTransfer = { ids, from, into, keep };
				await shell.popOut({ path: "/vault", draft: { transfer }, vaultId: from });
				return;
			}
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
			carried.current = { pending: next, carry };
			setPending({ ...next, armed: false });
			try {
				await actions.switchVault(into);
			} catch (e) {
				drop();
				throw e;
			}
			setPending({ ...next, armed: true });
		},
		[activeId, actions, files, conflicts, storage, vaultCrypto, drop, canPopOut, shell],
	);

	const cancel = useCallback(() => {
		const from = carried.current?.pending.from;
		drop();
		if (from) void actions.showVault(from);
	}, [drop, actions]);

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
	// biome-ignore lint/correctness/useExhaustiveDependencies: run re-runs this once one it waited for ends
	useEffect(() => {
		if (isLocked || !synced.ready || !activeId) return;
		if (busy.current) {
			waitingRun.current = true;
			return;
		}
		const armed =
			pending?.armed && carried.current?.pending.id === pending.id ? carried.current : null;
		if (armed && armed.pending.into !== activeId) drop();
		const waiting = armed?.pending.into === activeId ? armed : null;
		const needsSettle = settledFor.current !== activeId;
		if (!needsSettle && !waiting) return;
		busy.current = true;
		settledFor.current = activeId;
		const vaultId = activeId;
		const asked = handedRef.current;
		handedRef.current = null;
		const failed = (move: { from: string; into: string; keep: boolean }) =>
			toast.show({
				message: move.keep
					? t`These didn't copy to ${nameOf(move.into)}.`
					: t`These didn't move. They're still in ${nameOf(move.from)}.`,
				variant: "error",
			});
		void (async () => {
			const settled = needsSettle
				? await settle(vaultId).catch((e) => {
						console.warn("[transfer] finishing a move out of this vault failed:", e);
						return false;
					})
				: true;
			// After settling, which would clear away the list a move starts by writing.
			if (asked?.from === vaultId) await start(asked).catch(() => failed(asked));
			if (!waiting) return;
			const { pending: move, carry } = waiting;
			try {
				if (!settled) throw new Error("this vault's own moves didn't finish");
				await place(move, carry);
			} catch {
				failed(move);
			} finally {
				if (carried.current === waiting) drop();
			}
		})().finally(() => {
			busy.current = false;
			if (!waitingRun.current) return;
			waitingRun.current = false;
			setRun((n) => n + 1);
		});
	}, [
		pending,
		run,
		activeId,
		isLocked,
		synced.ready,
		settle,
		start,
		place,
		drop,
		toast,
		nameOf,
		t,
	]);

	const value = useMemo(() => ({ pending, start, cancel }), [pending, start, cancel]);
	return <VaultTransferContext.Provider value={value}>{children}</VaultTransferContext.Provider>;
}
