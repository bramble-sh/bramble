import { useLingui } from "@lingui/react/macro";
import { ChevronRight, Lock, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useFlag } from "../../hooks/useFlag";
import { useVaultActions } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { SYNC_LAST_SYNCED_KEY } from "../../sync";
import { mailboxStatusKey } from "../../sync/mailbox";
import { syncKeyFor } from "../../sync/sync-keys";
import { formatAgo } from "../../util/format-date";
import { isVaultOpen, keptOpen } from "../../vault/open-vaults";
import { type VaultSyncSummary, vaultSyncSummary } from "../../vault/sync-summary";
import { parseVaultColor, vaultColorClass } from "../../vault/vault-colors";
import { displayLabel } from "../../vault/vault-registry";
import { leaveVault } from "../entry-save";
import { Button } from "./ui/button";
import { useToast } from "./ui/toast";
import { cn } from "./ui/utils";

/** Up-to-two-letter avatar initials for a vault label. */
export function initials(label: string): string {
	const words = label.trim().split(/\s+/).filter(Boolean);
	if (words.length === 0) return "V";
	if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
	return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

/** A vault's avatar colours: its pastel with dark letters, Bramble's own (Old rose) for one with none. */
export function avatarClass(color: string | undefined): string {
	return vaultColorClass(parseVaultColor(color)).soft;
}

/** Each vault's sync, read from what the device keeps outside the vault, so a locked one has it. */
function useSyncSummaries(ids: readonly string[]): ReadonlyMap<string, VaultSyncSummary> {
	const { storage } = usePlatform();
	const [summaries, setSummaries] = useState<ReadonlyMap<string, VaultSyncSummary>>(new Map());
	const key = ids.join(",");
	// biome-ignore lint/correctness/useExhaustiveDependencies: key stands for ids, a fresh array each render
	useEffect(() => {
		let live = true;
		const read = (k: string) => storage.getMeta(k).catch(() => undefined);
		void Promise.all(
			ids.map(
				async (id): Promise<[string, VaultSyncSummary]> => [
					id,
					vaultSyncSummary(
						await read(syncKeyFor("sync.group", id)),
						await read(syncKeyFor(SYNC_LAST_SYNCED_KEY, id)),
						await read(syncKeyFor("sync.stopped", id)),
						await read(mailboxStatusKey(id)),
					),
				],
			),
		).then((pairs) => {
			if (live) setSummaries(new Map(pairs));
		});
		return () => {
			live = false;
		};
	}, [storage, key]);
	return summaries;
}

const NONE: ReadonlySet<string> = new Set();

/** The vaults open, on screen or behind it, where the platform keeps several open; else none. */
export function useOpenVaults(): ReadonlySet<string> {
	const { crypto } = usePlatform();
	const ids = useVaultRegistry().vaults.map((v) => v.id);
	const several = useFlag("severalVaults");
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const key = ids.join(",");
	// biome-ignore lint/correctness/useExhaustiveDependencies: key stands for ids, a fresh array each render
	useEffect(() => {
		let live = true;
		const read = async () => {
			const held = await Promise.all(ids.map((id) => isVaultOpen(crypto, id)));
			if (live) setOpen(new Set(ids.filter((_, i) => held[i])));
		};
		void read();
		const stops = ids.flatMap((id) => {
			const own = keptOpen(crypto, id);
			if (!own) return [];
			return [own.onExternalLock(() => void read()), own.onExternalUnlock?.(() => void read())];
		});
		return () => {
			live = false;
			for (const stop of stops) stop?.();
		};
	}, [crypto, key]);
	return several ? open : NONE;
}

/** Each vault's sync as one line ("Synced · 3 devices · 2 min ago", "This device only"), behind
 * "Unlocked" for one still open behind the vault on screen. For the rows that list vaults: these, and the vault switcher's menu. */
export function useVaultSyncLines(): (id: string) => string {
	const { vaults, activeId } = useVaultRegistry();
	const { t } = useLingui();
	const ids = vaults.map((v) => v.id);
	const summaries = useSyncSummaries(ids);
	const open = useOpenVaults();
	const sync = (s: VaultSyncSummary): string => {
		if (s.kind === "local") return t`This device only`;
		if (s.kind === "stopped") return t`Not syncing`;
		const parts = [s.devices === undefined ? t`Synced` : t`Synced · ${s.devices} devices`];
		if (s.at !== undefined) parts.push(formatAgo(s.at));
		return parts.join(" · ");
	};
	return (id) => {
		const s = summaries.get(id);
		if (!s) return "\u00a0";
		// The one on screen is plainly open.
		return open.has(id) && id !== activeId ? `${t`Unlocked`} · ${sync(s)}` : sync(s);
	};
}

/** Padding that keeps a row's text clear of its LockVaultButton. */
export const LOCK_ROOM = "pe-11";

/** Locks one open vault and leaves the rest. Lies over the end of its row, which is `relative`, takes
 * the hover for both and pads itself with LOCK_ROOM, so the row is as wide as the others. */
export function LockVaultButton({
	id,
	label,
	role,
}: {
	id: string;
	label: string;
	role?: "menuitem";
}) {
	const { activeId } = useVaultRegistry();
	const { lockVault } = useVaultActions();
	const toast = useToast();
	const { t } = useLingui();
	const lock = async () => {
		await (id === activeId ? leaveVault(() => lockVault(id)) : lockVault(id));
	};
	return (
		<Button
			variant="ghost"
			size="none"
			role={role}
			data-row-action
			className="absolute inset-y-0 my-auto inset-e-1 h-fit p-2 pointer-coarse:p-2.5 hover:bg-foreground/10"
			onClick={() => {
				lock().catch(() => toast.show({ message: t`Couldn't lock ${label}.`, variant: "error" }));
			}}
			aria-label={t`Lock ${label}`}
			title={t`Lock ${label}`}
		>
			<Lock className="w-4 h-4" />
		</Button>
	);
}

/**
 * The vault rows, shared by the launch-time picker and the import screen so a user choosing
 * where a credential transfer lands sees the same list they know from unlocking.
 */
export function VaultChoiceList({
	onSelect,
	deleting = false,
	lockable = false,
	exclude,
	disabled = false,
}: {
	onSelect: (id: string, label: string) => void;
	/** Rows pick a vault to delete rather than to open (the picker's "Delete a vault"). */
	deleting?: boolean;
	/** An open vault's row can lock it (the picker, where nothing else on screen does). */
	lockable?: boolean;
	/** A vault left off the list: the open one, when choosing where entries go. */
	exclude?: string;
	disabled?: boolean;
}) {
	const { vaults } = useVaultRegistry();
	const { t } = useLingui();
	const describe = useVaultSyncLines();
	const open = useOpenVaults();

	// One surface: a hairline over the first row and under each, no cards.
	return (
		<div className="border-t border-border">
			{vaults.map((v, i) => {
				if (v.id === exclude) return null;
				const label = displayLabel(v, i);
				const locks = lockable && !deleting && open.has(v.id);
				return (
					<div key={v.id} className="relative border-b border-border hover:bg-muted">
						<Button
							variant="link"
							size="none"
							fullWidth
							data-testid="vault-row"
							disabled={disabled}
							onClick={() => onSelect(v.id, label)}
							aria-label={deleting ? t`Delete ${label}` : undefined}
							className={cn(
								"group flex min-w-0 gap-3 rounded-none px-2 py-2.5 text-start text-foreground hover:text-foreground",
								locks && LOCK_ROOM,
							)}
						>
							<span
								className={`icon-sized flex-none w-[38px] h-[38px] rounded-full text-[0.72rem] font-semibold flex items-center justify-center ${avatarClass(v.color)}`}
							>
								{initials(label)}
							</span>
							<span className="flex-1 min-w-0">
								<span className="block text-base font-semibold leading-tight truncate">
									{label}
								</span>
								<span className="block text-xs leading-snug text-muted-foreground">
									{describe(v.id)}
								</span>
							</span>
							{deleting ? (
								<Trash2 className="flex-none w-4 h-4 text-destructive" />
							) : (
								!locks && <ChevronRight className="flex-none w-4 h-4 text-muted-foreground" />
							)}
						</Button>
						{locks && <LockVaultButton id={v.id} label={label} />}
					</div>
				);
			})}
		</div>
	);
}
