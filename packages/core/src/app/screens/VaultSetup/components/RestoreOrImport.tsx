import { Trans } from "@lingui/react/macro";
import { ArchiveRestore, Loader2 } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { FilePickerRow } from "../../../components/FilePickerRow";
import type { NewVaultImport } from "../../Import/ImportShell";
import { RestoreShell } from "../../Restore/RestoreShell";

// Lazy: the import parsers (kdbx, csv, zip) are heavy, and most people set up without them.
const ImportShell = lazy(() =>
	import("../../Import/ImportShell").then((m) => ({ default: m.ImportShell })),
);

/**
 * Setup's "Restore or import" tab: one list, a Bramble backup first and every other app's export
 * after it. A backup restores as the vault it was, under its own master password; an export
 * becomes a new vault under one chosen here.
 */
export function RestoreOrImport({
	onRestored,
	into,
}: {
	onRestored: (result: { addedNew: boolean }) => void;
	into: NewVaultImport;
}) {
	const [backup, setBackup] = useState<File | null>(null);
	if (backup) {
		return <RestoreShell file={backup} onBack={() => setBackup(null)} onRestored={onRestored} />;
	}
	return (
		<Suspense
			fallback={
				<div className="flex justify-center py-12">
					<Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
				</div>
			}
		>
			<ImportShell
				into={into}
				leading={
					<FilePickerRow
						accept=".bramble"
						icon={<ArchiveRestore className="w-4 h-4" />}
						title={<Trans>Bramble backup</Trans>}
						subtitle={<Trans>The one you saved with Export a backup, or a cloud backup.</Trans>}
						onPick={(file) => {
							if (file) setBackup(file);
						}}
					/>
				}
			/>
		</Suspense>
	);
}
