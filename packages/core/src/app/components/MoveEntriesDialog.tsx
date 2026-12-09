import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { type Entry, useVaultState } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { displayLabel } from "../../vault/vault-registry";
import { useVaultTransfer } from "../hooks/useVaultTransfer";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Modal, ModalHeader } from "./ui/modal";
import { VaultChoiceList } from "./VaultChoiceList";

/** Move entries into another vault, or copy them with "Keep a copy" ticked. */
export function MoveEntriesDialog({
	open,
	entries,
	onClose,
	onDone,
}: {
	open: boolean;
	entries: readonly Entry[];
	onClose: () => void;
	/** The move has started: the vault is switching to where the entries go. */
	onDone: () => void;
}) {
	const { activeId, vaults } = useVaultRegistry();
	const { conflicts, files } = useVaultState();
	const platform = usePlatform();
	const { start } = useVaultTransfer();
	const { t } = useLingui();
	const [keep, setKeep] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const index = vaults.findIndex((v) => v.id === activeId);
	const here = index >= 0 ? displayLabel(vaults[index]!, index) : "";
	// A move deletes here, which would take an entry's other versions with it.
	const conflicted = entries.some((e) => conflicts.has(e.id));
	// Only some apps can carry an attachment into another vault; elsewhere it would stay behind.
	const canCarryFiles = Boolean(activeId && platform.files?.forVault(activeId).stage);
	const withFiles = new Set(files.flatMap((f) => (f.entryId ? [f.entryId] : [])));
	const filesStay = !canCarryFiles && entries.some((e) => withFiles.has(e.id));
	const blocked = !keep && (conflicted || filesStay);
	const count = entries.length;

	const pick = async (into: string) => {
		setBusy(true);
		setError(null);
		try {
			await start({ ids: entries.map((e) => e.id), into, keep });
			onDone();
		} catch (e) {
			setError(e instanceof Error && e.message ? e.message : t`These didn't move.`);
			setBusy(false);
		}
	};

	return (
		<Modal open={open} onClose={() => !busy && onClose()} className="max-w-sm">
			<div className="px-4.5 pt-4 pb-4.5 space-y-3">
				<ModalHeader
					title={
						keep ? (
							<Plural value={count} one="Copy # entry to" other="Copy # entries to" />
						) : (
							<Plural value={count} one="Move # entry to" other="Move # entries to" />
						)
					}
					onClose={onClose}
					disabled={busy}
				/>
				<VaultChoiceList
					exclude={activeId}
					disabled={busy || blocked}
					onSelect={(id) => void pick(id)}
				/>
				<Checkbox checked={keep} onChange={setKeep}>
					<span className="text-sm">{t`Keep a copy in ${here}`}</span>
				</Checkbox>
				{!keep && conflicted && (
					<p className="text-xs text-muted-foreground">
						<Trans>Resolve sync conflicts first, or keep a copy here.</Trans>
					</p>
				)}
				{!keep && filesStay && (
					<p className="text-xs text-muted-foreground">
						<Trans>Attachments can't move from this app yet. Keep a copy here instead.</Trans>
					</p>
				)}
				{keep && filesStay && (
					<p className="text-xs text-muted-foreground">{t`Attachments stay in ${here}.`}</p>
				)}
				{error && <p className="text-xs text-destructive">{error}</p>}
				<div className="flex justify-end">
					<Button
						variant="text"
						size="none"
						onClick={onClose}
						disabled={busy}
						className="py-1 text-base"
					>
						<Trans>Cancel</Trans>
					</Button>
				</div>
			</div>
		</Modal>
	);
}
