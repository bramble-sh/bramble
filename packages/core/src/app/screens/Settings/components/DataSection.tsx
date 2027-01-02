import { Trans, useLingui } from "@lingui/react/macro";
import {
	ArchiveRestore,
	ArrowLeftRight,
	DatabaseBackup,
	Download,
	KeyRound,
	Upload,
} from "lucide-react";
import { useState } from "react";
import { BackupIncompleteError } from "../../../../backup/archive";
import { usePlatform } from "../../../../context/PlatformContext";
import {
	exchangeBlockedReason,
	useExchangeAvailability,
} from "../../../../hooks/useExchangeAvailability";
import { useVault } from "../../../../hooks/useVault";
import { errorMessage } from "../../../../util/error-message";
import { blockedMessage } from "../../../components/backup-blocked";
import { ReauthField } from "../../../components/ReauthField";
import { Button } from "../../../components/ui/button";
import { useToast } from "../../../components/ui/toast";
import { useReauth } from "../../../hooks/useReauth";
import { KdbxExportDialog } from "./KdbxExportDialog";
import { Row, RowGroup, Section } from "./primitives";

/**
 * Import & backup, split by whose format it is: our own `.bramble` (round-trips everything,
 * stays encrypted) above, other vendors' formats below. Each group pairs its import with its
 * export so the way in and the way out sit together.
 */
export function DataSection() {
	const { shell, exchange, crypto } = usePlatform();
	const { exportVault, exportToApp, files } = useVault();
	const { t } = useLingui();
	const { show } = useToast();
	const [kdbxOpen, setKdbxOpen] = useState(false);
	const [exporting, setExporting] = useState(false);
	const [sending, setSending] = useState(false);
	// The other app gets every login, code and passkey, so sending asks again who is there.
	const [confirmingSend, setConfirmingSend] = useState(false);
	const reauth = useReauth();
	// Presence of the adapter only means this build can ask. Whether THIS device can transfer
	// is a runtime answer, and when it's no the row says why rather than vanishing.
	const availability = useExchangeAvailability();
	const blocked = exchangeBlockedReason(availability);

	// Refused whole rather than saved without some of the vault: a file that looks like a backup
	// and is not one is worse than no file. Busy until the save resolves, which on Android is once
	// its copy is whole, well after the save dialog has closed for a large vault: a second tap
	// mustn't start another export over it.
	const exportBackup = async () => {
		if (exporting) return;
		setExporting(true);
		try {
			await exportVault();
		} catch (e) {
			show({
				message:
					e instanceof BackupIncompleteError
						? blockedMessage(e.blocked)
						: t`Couldn't export the backup: ${errorMessage(e)}`,
				variant: "error",
				icon: Download,
			});
		} finally {
			setExporting(false);
		}
	};

	// The OS runs the picker and the consent sheet, so the only outcomes we report are the
	// lossy-mapping warnings and an outright failure. A cancel is silent by design.
	const send = async (e: React.SyntheticEvent) => {
		e.preventDefault();
		if (!reauth.ready) return;
		setSending(true);
		try {
			const warnings = await exportToApp(reauth.auth());
			setConfirmingSend(false);
			reauth.reset();
			if (warnings.length > 0) {
				show({ message: warnings[0] ?? "", variant: "info", icon: ArrowLeftRight });
			}
		} catch (err) {
			if (reauth.takeError(err)) return;
			show({
				message: t`That transfer didn't go through.`,
				variant: "error",
				icon: ArrowLeftRight,
			});
		} finally {
			setSending(false);
		}
	};
	return (
		<Section icon={<DatabaseBackup className="w-4 h-4 text-primary" />} title={t`Import & backup`}>
			<RowGroup label={shell.appName}>
				<Row
					icon={<ArchiveRestore className="w-4 h-4 text-primary" />}
					title={t`Import a backup`}
					subtitle={t`Add an encrypted .bramble backup or export to this vault. Does not replace on conflict.`}
				>
					<Button
						variant="secondary"
						size="sm"
						aria-label={t`Import a backup`}
						onClick={() => void shell.openSetup("import-backup")}
					>
						<Trans>Import</Trans>
					</Button>
				</Row>
				{shell.exportBytes && (
					<Row
						icon={<Download className="w-4 h-4 text-primary" />}
						title={t`Export a backup`}
						subtitle={t`Save an encrypted .bramble copy of your vault.`}
					>
						{/* Both groups render a button reading "Export"; the aria-label distinguishes them
						    for screen readers, which would otherwise announce the pair identically. While
						    busy it reads "Exporting…", as on screen, and stays focusable: a focused button
						    that turns disabled drops keyboard focus to the page. */}
						<Button
							variant="secondary"
							size="sm"
							aria-disabled={exporting || undefined}
							aria-label={exporting ? t`Exporting…` : t`Export an encrypted backup`}
							onClick={() => void exportBackup()}
						>
							{exporting ? <Trans>Exporting…</Trans> : <Trans>Export</Trans>}
						</Button>
					</Row>
				)}
			</RowGroup>
			<RowGroup label={t`Other vendors`}>
				<Row
					icon={<Upload className="w-4 h-4 text-primary" />}
					title={t`Import from another manager`}
					subtitle={t`Supported: 1Password, Bitwarden, KeePass, Proton Pass, Apple, Google and more`}
				>
					{/* Both groups render a button reading "Import", told apart by their aria-labels. */}
					<Button
						variant="secondary"
						size="sm"
						aria-label={t`Import from another manager`}
						onClick={() => void shell.openSetup("import")}
					>
						<Trans>Import</Trans>
					</Button>
				</Row>
				{shell.exportBytes && crypto.saveKdbx && (
					<Row
						icon={<KeyRound className="w-4 h-4 text-primary" />}
						title={t`Export as KeePass`}
						subtitle={t`Save a .kdbx you can open in KeePassXC or any KeePass app.`}
					>
						<Button
							variant="secondary"
							size="sm"
							aria-label={t`Export as KeePass`}
							onClick={() => setKdbxOpen(true)}
						>
							<Trans>Export</Trans>
						</Button>
					</Row>
				)}
				{exchange && (
					<Row
						icon={<ArrowLeftRight className="w-4 h-4 text-primary" />}
						title={t`Send to another app`}
						subtitle={
							blocked ??
							(files.length > 0
								? t`Send your logins, codes and passkeys to another password app on this device. Attachments aren't sent.`
								: t`Send your logins, codes and passkeys to another password app on this device.`)
						}
					>
						{!confirmingSend && (
							<Button
								variant="secondary"
								size="sm"
								disabled={blocked !== null || availability === null}
								aria-label={t`Send to another app`}
								onClick={() => setConfirmingSend(true)}
							>
								<Trans>Send</Trans>
							</Button>
						)}
					</Row>
				)}
				{exchange && confirmingSend && (
					<form className="space-y-2" onSubmit={(e) => void send(e)}>
						<ReauthField reauth={reauth} autoFocus disabled={sending} />
						<div className="flex gap-2">
							<Button type="submit" variant="primary" size="sm" disabled={sending || !reauth.ready}>
								{sending ? <Trans>Sending…</Trans> : <Trans>Send</Trans>}
							</Button>
							<Button
								variant="secondary"
								size="sm"
								disabled={sending}
								onClick={() => {
									setConfirmingSend(false);
									reauth.reset();
								}}
							>
								<Trans>Cancel</Trans>
							</Button>
						</div>
					</form>
				)}
			</RowGroup>
			<KdbxExportDialog open={kdbxOpen} onClose={() => setKdbxOpen(false)} />
		</Section>
	);
}
