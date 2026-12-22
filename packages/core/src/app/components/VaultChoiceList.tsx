import { useLingui } from "@lingui/react/macro";
import { ChevronRight, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { SYNC_LAST_SYNCED_KEY } from "../../sync";
import { syncKeyFor } from "../../sync/sync-keys";
import { formatAgo } from "../../util/format-date";
import { type VaultSyncSummary, vaultSyncSummary } from "../../vault/sync-summary";
import { parseVaultColor, vaultColorClass } from "../../vault/vault-colors";
import { displayLabel } from "../../vault/vault-registry";
import { Button } from "./ui/button";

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

/** Each vault's sync as one line ("Synced · 3 devices · 2 min ago", "This device only"), for the
 * rows that list vaults: these, and the vault switcher's menu. */
export function useVaultSyncLines(): (id: string) => string {
	const { vaults } = useVaultRegistry();
	const { t } = useLingui();
	const summaries = useSyncSummaries(vaults.map((v) => v.id));
	return (id) => {
		const s = summaries.get(id);
		if (!s) return "\u00a0";
		if (s.kind === "local") return t`This device only`;
		if (s.kind === "stopped") return t`Not syncing`;
		const parts = [s.devices === undefined ? t`Synced` : t`Synced · ${s.devices} devices`];
		if (s.at !== undefined) parts.push(formatAgo(s.at));
		return parts.join(" · ");
	};
}

/**
 * The vault rows, shared by the launch-time picker and the import screen so a user choosing
 * where a credential transfer lands sees the same list they know from unlocking.
 */
export function VaultChoiceList({
	onSelect,
	deleting = false,
	exclude,
	disabled = false,
}: {
	onSelect: (id: string, label: string) => void;
	/** Rows pick a vault to delete rather than to open (the picker's "Delete a vault"). */
	deleting?: boolean;
	/** A vault left off the list: the open one, when choosing where entries go. */
	exclude?: string;
	disabled?: boolean;
}) {
	const { vaults } = useVaultRegistry();
	const { t } = useLingui();
	const describe = useVaultSyncLines();

	// One surface: a hairline over the first row and under each, no cards.
	return (
		<div className="border-t border-border">
			{vaults.map((v, i) => {
				if (v.id === exclude) return null;
				const label = displayLabel(v, i);
				return (
					<Button
						key={v.id}
						variant="link"
						size="none"
						fullWidth
						data-testid="vault-row"
						disabled={disabled}
						onClick={() => onSelect(v.id, label)}
						aria-label={deleting ? t`Delete ${label}` : undefined}
						className="group flex gap-3 rounded-none border-b border-border px-2 py-2.5 text-start text-foreground hover:text-foreground hover:bg-muted"
					>
						<span
							className={`icon-sized flex-none w-[38px] h-[38px] rounded-full text-[0.72rem] font-semibold flex items-center justify-center ${avatarClass(v.color)}`}
						>
							{initials(label)}
						</span>
						<span className="flex-1 min-w-0">
							<span className="block text-base font-semibold leading-tight truncate">{label}</span>
							<span className="block text-xs leading-snug text-muted-foreground">
								{describe(v.id)}
							</span>
						</span>
						{deleting ? (
							<Trash2 className="flex-none w-4 h-4 text-destructive" />
						) : (
							<ChevronRight className="flex-none w-4 h-4 text-muted-foreground" />
						)}
					</Button>
				);
			})}
		</div>
	);
}
