import { useEffect, useRef, useState } from "react";
import type { CreatedVault, EntryData } from "../../../hooks/useVault";
import type { PlacedAttachment } from "../../../import";
import { tagImport } from "../../../import/tag-import";
import { importTag } from "../../../vault/tags";
import type { VaultColor } from "../../../vault/vault-colors";
import type { NewVaultImport } from "./ImportShell";
import type { PlannedVault } from "./util/source-vaults";

interface Run {
	plan: PlannedVault[];
	/** Every vault the import makes gets the one master password set for it. */
	password: string;
	/** One time for every vault's tag, so one search finds the whole import in each. */
	at: Date;
	step: number;
	/** The vault `plan[step]` goes into. */
	vault: CreatedVault;
	made: { name?: string; imported: number; files: number }[];
}

/**
 * Setup's import, written into the vaults it creates, one at a time: create a vault, wait until the
 * app has moved to it, write its part, then create the next under the same master password and
 * emergency code. createVault resolves a render before the move, and a write made then goes into
 * whichever vault was open (docs/multiple-vaults.md, the binding trap).
 */
export function useNewVaultWrite({
	into,
	vaultOpen,
	activeId,
	importEntries,
	release,
	failure,
	fromFile,
}: {
	into: NewVaultImport | undefined;
	vaultOpen: boolean;
	activeId: string | null | undefined;
	importEntries: (items: EntryData[], attachments: PlacedAttachment[]) => Promise<unknown>;
	release: () => void;
	failure: (err: unknown) => string;
	fromFile: boolean;
}) {
	const [run, setRun] = useState<Run | null>(null);
	const wrote = useRef(-1);
	useEffect(() => {
		if (!into || !run || wrote.current >= run.step) return;
		if (!vaultOpen || activeId !== run.vault.vaultId) return;
		wrote.current = run.step;
		void (async () => {
			const part = run.plan[run.step];
			let error: string | undefined;
			let done = { name: part?.name, imported: 0, files: 0 };
			try {
				if (part) {
					const tagged = tagImport(part.items, part.attachments, run.at);
					await importEntries(tagged.items, tagged.attachments);
					done = { ...done, imported: part.items.length, files: part.attachments.length };
				}
			} catch (err) {
				error = failure(err);
			}
			const made = [...run.made, done];
			const next = run.plan[run.step + 1];
			if (!error && next) {
				try {
					const vault = await into.create(
						run.password,
						next.name ?? "",
						undefined,
						run.vault.recoveryCode,
					);
					setRun({ ...run, step: run.step + 1, vault, made });
					return;
				} catch (err) {
					error = failure(err);
				}
			}
			release();
			into.onDone({
				recoveryCode: run.vault.recoveryCode,
				vaults: made,
				tag: importTag(run.at),
				fromFile,
				error,
			});
		})();
	}, [into, run, vaultOpen, activeId, importEntries, release, failure, fromFile]);

	/** Create the first vault. Rejects as createVault does, with nothing made. */
	const start = async (
		plan: PlannedVault[],
		password: string,
		label: string,
		color: VaultColor | undefined,
	) => {
		if (!into) return;
		const vault = await into.create(password, label, color);
		setRun({ plan, password, at: new Date(), step: 0, vault, made: [] });
	};

	return { start };
}
