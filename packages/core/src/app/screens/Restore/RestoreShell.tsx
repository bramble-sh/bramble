import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ArchiveRestore, ArrowLeft, Loader2, LockIcon, Tag, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
	checkBackupPassword,
	commitRestore,
	fileSource,
	type PickedBackup,
	type PickFailure,
	type RestoreOutcome,
	readPickedBackup,
} from "../../../backup/restore";
import { usePlatform } from "../../../context/PlatformContext";
import { useVault } from "../../../hooks/useVault";
import { useVaultRegistry } from "../../../hooks/useVaultRegistry";
import { CryptoErrorText } from "../../components/CryptoErrorText";
import { FilePickerRow } from "../../components/FilePickerRow";
import { DoneMark, GlyphHeader } from "../../components/GlyphHeader";
import { Button } from "../../components/ui/button";
import { PasswordField } from "../../components/ui/password-field";
import { TextField } from "../../components/ui/text-field";

function Wrapper({
	children,
	onClose,
	embedded,
}: {
	children: React.ReactNode;
	onClose?: () => void;
	/** Setup-tab embedding: render bare so the parent's header + tabs stay visible. */
	embedded?: boolean;
}) {
	const { t } = useLingui();
	if (embedded) return <>{children}</>;
	return (
		<div className="relative min-h-screen bg-background flex items-center justify-center p-6">
			{onClose && (
				<Button
					variant="ghost"
					size="icon"
					onClick={onClose}
					aria-label={t`Close`}
					className="absolute top-4 right-4 z-10 text-muted-foreground hover:text-foreground"
				>
					<X className="w-4 h-4" />
				</Button>
			)}
			<div className="w-full max-w-xl">{children}</div>
		</div>
	);
}

/**
 * Restore a .bramble backup: validate the VLT1 blob and verify the backup's master password
 * (non-destructively). If no vault exists yet, it fills the first vault and unlocks it. If a vault
 * already exists, it is added as a NEW vault (never overwriting an existing one) and left locked to
 * open from the picker. Opened in the setup tab via shell.openSetup("restore"). See
 * docs/cloud-storage-backups.md and docs/multiple-vaults.md (Restore destination).
 */
export function RestoreShell({
	onClose,
	onRestored,
	embedded,
}: {
	onClose?: () => void;
	/** Called after a successful restore instead of showing the terminal "Vault restored/added"
	 * screen. Used when embedded in the setup flow, which owns the post-restore screen. `addedNew`
	 * distinguishes a new locked vault (vaults already existed) from the first vault unlocked in place. */
	onRestored?: (result: { addedNew: boolean }) => void;
	/** Render as an inline panel (no full-screen wrapper or own header) for the setup "Restore from
	 * backup" tab, so clicking the tab keeps the tabs/header visible. Standalone otherwise. */
	embedded?: boolean;
}) {
	const { unlock } = useVault();
	const { createRecord } = useVaultRegistry();
	const { shell, crypto, storage, files } = usePlatform();
	const { t } = useLingui();
	// Whether a vault already exists here: gates the "this replaces your vault" warning, which is
	// wrong on a fresh install (nothing to replace, e.g. onboarding restore on mobile).
	const [hasVault, setHasVault] = useState(false);
	useEffect(() => {
		let alive = true;
		storage
			.hasVaultHandle()
			.then((v) => {
				if (alive) setHasVault(v);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [storage]);
	const [picked, setPicked] = useState<(PickedBackup & { name: string }) | null>(null);
	const [password, setPassword] = useState("");
	// Optional name for the restored vault when it's added as a new one (vaults already exist).
	const [label, setLabel] = useState("");
	const [busy, setBusy] = useState(false);
	const [done, setDone] = useState(false);
	// True when the restore added a new vault (locked, to unlock from the picker) rather than
	// filling the first/only vault (which is unlocked in place). Changes the terminal message.
	const [addedNew, setAddedNew] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// What happened to the backup's attachments, for the finish screen.
	const [outcome, setOutcome] = useState<(RestoreOutcome & { notCarried: number }) | null>(null);

	const pickError = (reason: PickFailure): string => {
		switch (reason) {
			case "damaged":
				return t`This backup can't be read. It may be damaged, or not a Bramble backup.`;
			case "no-password":
				return t`This backup has no master password, so it can't be restored here.`;
			default:
				return t`That doesn't look like a Bramble backup (.bramble) file.`;
		}
	};

	const onFile = async (file: File | undefined) => {
		if (!file) return;
		setError(null);
		setBusy(true);
		try {
			// A plain vault, or one archive of a vault and its attachments, read through the file
			// itself: only the vault and the archive's directory now, the attachments at restore.
			const read = await readPickedBackup(fileSource(file));
			if (!read.ok) {
				setError(pickError(read.reason));
				return;
			}
			setPicked({ ...read.picked, name: file.name });
			setPassword("");
		} catch (e) {
			setError(e instanceof Error ? e.message : t`Couldn't read this file.`);
		} finally {
			setBusy(false);
		}
	};

	const restore = async () => {
		if (!picked || !password) return;
		setBusy(true);
		setError(null);
		try {
			// Verify the backup's password BEFORE replacing anything, so a typo can't
			// destroy the vault currently on this device.
			const checked = await checkBackupPassword(crypto, picked, password);
			if (!checked) {
				setError(t`Incorrect master password for this backup.`);
				return;
			}
			// A vault already exists: NEVER overwrite it. The backup becomes a brand-new vault, so a
			// stray restore can't cost the user the vault on this device; it has no sync identity
			// yet, so nothing needs resetting, and it is left locked to open from the picker with
			// the backup's password. With no vault here it fills the first one and is unlocked in
			// place. See docs/multiple-vaults.md (Restore destination).
			//
			// Every write NAMES the new id. An id-less write used to mint the record itself, and
			// closing that hole (issue #27, ghost records) is why the id is minted first (issue #41).
			const result = await commitRestore(
				{
					hasVault,
					createRecord,
					writeVaultBlob: (bytes, id) => storage.writeVaultBlob(bytes, id),
					files,
					resetSyncState: async () => {
						await shell.resetSyncState?.();
					},
					// Named: createRecord only just selected it via React state, so the `unlock` in hand
					// still closes over no active id and would record null for the crypto layer.
					unlock: (pw, id) => unlock(pw, id),
				},
				picked,
				password,
				label,
			);
			const notCarried = checked.notCarried ?? 0;
			setOutcome({ ...result, notCarried });
			// Anything to say about the attachments is shown here even when embedded, because the
			// embedding flow's own finish screen would drop it, and "keep the backup file" is not a
			// message to lose. A clean restore hands straight back as before.
			const needsNote = result.rejected > 0 || result.unstorable > 0 || notCarried > 0;
			if (onRestored && !needsNote) onRestored({ addedNew: result.addedNew });
			else {
				setAddedNew(result.addedNew);
				setDone(true);
			}
		} catch (e) {
			// Kept raw: CryptoErrorText renders it, so an internal code or raw crypto text never shows.
			setError(e instanceof Error ? e.message : t`Couldn't restore this backup.`);
		} finally {
			setBusy(false);
		}
	};

	if (done) {
		// Reached while embedded only when there is something to say about the attachments, so
		// Done then hands back to the embedding flow instead of closing.
		const finish = onClose ?? (onRestored ? () => onRestored({ addedNew }) : undefined);
		return (
			<Wrapper onClose={onClose} embedded={embedded}>
				<div className="text-center space-y-3">
					<DoneMark />
					<h1 className="font-heading text-2xl leading-tight">
						{addedNew ? <Trans>Vault added</Trans> : <Trans>Vault restored</Trans>}
					</h1>
					<p className="text-sm text-muted-foreground">
						{addedNew ? (
							<Trans>
								Your backup was added as a new vault. Open it from the vault list and unlock it with
								its master password.
							</Trans>
						) : onClose ? (
							<Trans>Your backup is now the vault on this device.</Trans>
						) : (
							<Trans>
								Your backup is now the vault on this device. You can close this tab and use the{" "}
								{shell.appName} popup.
							</Trans>
						)}
					</p>
					{outcome && outcome.restored > 0 && (
						<p className="text-sm text-muted-foreground">
							<Plural
								value={outcome.restored}
								one="# attachment restored with it."
								other="# attachments restored with it."
							/>
						</p>
					)}
					{outcome && outcome.rejected > 0 && (
						<p className="text-sm text-warning">
							<Plural
								value={outcome.rejected}
								one="# attachment in the backup file was damaged and wasn't restored. The vault still lists it."
								other="# attachments in the backup file were damaged and weren't restored. The vault still lists them."
							/>
						</p>
					)}
					{outcome && outcome.notCarried > 0 && (
						<p className="text-sm text-warning">
							<Plural
								value={outcome.notCarried}
								one="# attachment the vault lists isn't in this backup, so it wasn't restored. An older backup may have it."
								other="# attachments the vault lists aren't in this backup, so they weren't restored. An older backup may have them."
							/>
						</p>
					)}
					{outcome && outcome.unstorable > 0 && (
						// The vault still lists them, but their files went nowhere: the backup file is where
						// they are now, and deleting it would lose them.
						<p className="text-sm text-warning">
							<Plural
								value={outcome.unstorable}
								one="This backup has # attachment, which Bramble can't store on this device yet. Keep the backup file, which still has it."
								other="This backup has # attachments, which Bramble can't store on this device yet. Keep the backup file, which still has them."
							/>
						</p>
					)}
					{finish && (
						<Button variant="primary" size="none" onClick={finish} className="px-5 py-2.5 text-sm">
							<Trans>Done</Trans>
						</Button>
					)}
				</div>
			</Wrapper>
		);
	}

	return (
		<Wrapper onClose={onClose} embedded={embedded}>
			{!embedded && (
				<GlyphHeader
					title={<Trans>Restore a backup</Trans>}
					subtitle={
						<Trans>Open an encrypted .bramble backup and make it the vault on this device.</Trans>
					}
				/>
			)}

			{!picked ? (
				<>
					<div className="border-t border-border">
						<FilePickerRow
							accept=".bramble"
							icon={<ArchiveRestore className="w-4 h-4" />}
							title={<Trans>Choose a .bramble file</Trans>}
							subtitle={<Trans>The one you saved with Export a backup, or a cloud backup.</Trans>}
							onPick={onFile}
						/>
					</div>
					{busy && (
						<div className="flex items-center justify-center gap-2 mt-4 text-sm text-muted-foreground">
							<Loader2 className="w-4 h-4 animate-spin" />
							<Trans>Reading file…</Trans>
						</div>
					)}
					{error && (
						<p className="text-sm text-destructive text-center mt-4">
							<CryptoErrorText message={error} />
						</p>
					)}
				</>
			) : (
				<form
					className="space-y-3"
					onSubmit={(e) => {
						e.preventDefault();
						void restore();
					}}
				>
					{hasVault ? (
						<>
							<p className="text-xs text-muted-foreground">
								<Trans>
									Restore <span className="text-foreground">{picked.name}</span> as a new vault.
									Your existing vaults are left untouched. Enter its master password.
								</Trans>
							</p>
							<TextField
								label={t`Vault name (optional)`}
								type="text"
								autoComplete="off"
								startAdornment={<Tag className="w-4 h-4" />}
								value={label}
								onChange={(e) => setLabel(e.target.value)}
							/>
						</>
					) : (
						<p className="text-xs text-muted-foreground">
							<Trans>
								Open <span className="text-foreground">{picked.name}</span> as the vault on this
								device. Enter its master password.
							</Trans>
						</p>
					)}
					<PasswordField
						label={t`Backup's master password`}
						startAdornment={<LockIcon className="w-4 h-4" />}
						value={password}
						autoFocus
						onChange={(e) => setPassword(e.target.value)}
						error={error ? <CryptoErrorText message={error} /> : undefined}
					/>
					<div className="pt-1 flex items-center justify-between gap-3">
						<Button
							variant="text"
							size="none"
							onClick={() => {
								setPicked(null);
								setPassword("");
								setError(null);
							}}
							disabled={busy}
							className="gap-1.5 px-2 py-1 text-sm"
						>
							<ArrowLeft className="w-3.5 h-3.5" />
							<Trans>Choose another file</Trans>
						</Button>
						<Button
							type="submit"
							variant="primary"
							size="none"
							className="px-4 py-2 text-sm font-semibold"
							disabled={busy || !password}
						>
							{busy ? (
								<>
									<Loader2 className="w-3.5 h-3.5 animate-spin" />
									<Trans>Restoring…</Trans>
								</>
							) : (
								<Trans>Restore vault</Trans>
							)}
						</Button>
					</div>
				</form>
			)}
		</Wrapper>
	);
}
