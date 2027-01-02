import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ArrowLeft, Loader2, Tag } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
	checkBackupKey,
	commitRestore,
	fileSource,
	type PickedBackup,
	type PickFailure,
	type RestoreOutcome,
	readPickedBackup,
} from "../../../backup/restore";
import { usePlatform } from "../../../context/PlatformContext";
import { useSecondFactorMessage } from "../../../hooks/useSecondFactorMessage";
import { useVault } from "../../../hooks/useVault";
import { useVaultRegistry } from "../../../hooks/useVaultRegistry";
import { CryptoErrorText } from "../../components/CryptoErrorText";
import { DoneMark } from "../../components/GlyphHeader";
import { Button } from "../../components/ui/button";
import { TextField } from "../../components/ui/text-field";
import { useVaultKey, VaultKeyFields } from "../../components/VaultKeyFields";
import { useSetupFinished } from "../../hooks/useSetupFinished";

/**
 * Restore a .bramble backup: validate the VLT1 blob and check what opens it (its master password,
 * with any second factor, or its emergency code) without changing anything. If no vault exists yet,
 * it fills the first vault and unlocks it. If a vault already exists, it is added as a NEW vault
 * (never overwriting an existing one) and left locked to open from the picker. A panel of the setup
 * screen's "Restore or import", whose list the file was picked from. See
 * docs/cloud-storage-backups.md and docs/multiple-vaults.md (Restore destination).
 */
export function RestoreShell({
	file,
	onBack,
	onRestored,
}: {
	/** The .bramble picked from that screen's list, read at once. */
	file: File;
	/** Back to that list, for another file. */
	onBack: () => void;
	/** After a successful restore: the setup flow owns the screen that follows. `addedNew`
	 * distinguishes a new locked vault (vaults already existed) from the first vault unlocked in place. */
	onRestored: (result: { addedNew: boolean }) => void;
}) {
	const { unlock, unlockWithRecoveryCode } = useVault();
	const secondFactorMessage = useSecondFactorMessage();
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
	const backupKey = useVaultKey(picked?.asks ?? null);
	// Optional name for the restored vault when it's added as a new one (vaults already exist).
	const [label, setLabel] = useState("");
	const [busy, setBusy] = useState(false);
	const [done, setDone] = useState(false);
	useSetupFinished(done);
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
			case "no-way-in":
				return t`This backup has no master password or emergency code, so it can't be opened here.`;
			default:
				return t`That doesn't look like a Bramble backup (.bramble) file.`;
		}
	};

	const onFile = async (file: File) => {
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
		} catch (e) {
			setError(e instanceof Error ? e.message : t`Couldn't read this file.`);
		} finally {
			setBusy(false);
		}
	};

	const handed = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: read once, the file handed in
	useEffect(() => {
		if (handed.current) return;
		handed.current = true;
		void onFile(file);
	}, [file]);

	const restore = async () => {
		const key = picked && backupKey.take();
		if (!key) return;
		setBusy(true);
		try {
			// Open the backup BEFORE replacing anything, so a typo can't destroy the vault currently
			// on this device.
			const checked = await checkBackupKey(crypto, picked, key);
			if (!checked) {
				backupKey.refuse(
					"emergencyCode" in key
						? t`Incorrect emergency code`
						: t`Incorrect master password for this backup.`,
				);
				return;
			}
			// A vault already exists: NEVER overwrite it. The backup becomes a brand-new vault, so a
			// stray restore can't cost the user the vault on this device; it has no sync identity
			// yet, so nothing needs resetting, and it is left locked to open from the picker with
			// what opened the backup. With no vault here it fills the first one and is unlocked in
			// place. See docs/multiple-vaults.md (Restore destination).
			//
			// Every write NAMES the new id. An id-less write used to mint the record itself, and
			// closing that hole (issue #27, ghost records) is why the id is minted first (issue #41).
			const result = await commitRestore(
				{
					hasVault,
					createRecord,
					writeVaultBlob: (bytes, id) => storage.writeVaultBlob(bytes, id),
					meta: storage,
					files,
					resetSyncState: async () => {
						await shell.resetSyncState?.();
					},
					// Named: createRecord only just selected it via React state, so the `unlock` in hand
					// still closes over no active id and would record null for the crypto layer.
					unlock: (id) =>
						"emergencyCode" in key
							? unlockWithRecoveryCode(key.emergencyCode, id)
							: unlock(key.password, id, checked.held),
				},
				picked,
				label,
			);
			const notCarried = checked.notCarried ?? 0;
			setOutcome({ ...result, notCarried });
			// Anything to say about the attachments is shown here, because the setup flow's own finish
			// screen would drop it, and "keep the backup file" is not a message to lose. A clean
			// restore hands straight back.
			const needsNote = result.rejected > 0 || result.unstorable > 0 || notCarried > 0;
			if (!needsNote) onRestored({ addedNew: result.addedNew });
			else {
				setAddedNew(result.addedNew);
				setDone(true);
			}
		} catch (e) {
			// Kept raw: CryptoErrorText renders it, so an internal code or raw crypto text never shows.
			backupKey.takeError(secondFactorMessage(e), t`Couldn't restore this backup.`);
		} finally {
			setBusy(false);
		}
	};

	if (done) {
		// Reached only when there is something to say about the attachments; Done then hands back
		// to the setup flow.
		return (
			<div className="text-center space-y-3">
				<DoneMark />
				<h1 className="font-heading text-2xl leading-tight">
					{addedNew ? <Trans>Vault added</Trans> : <Trans>Vault restored</Trans>}
				</h1>
				<p className="text-sm text-muted-foreground">
					{addedNew ? (
						<Trans>Your backup was added as a new vault. Open it from the vault list.</Trans>
					) : (
						<Trans>Your backup is now the vault on this device.</Trans>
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
							one="# attachment in the backup was damaged and wasn't restored."
							other="# attachments in the backup were damaged and weren't restored."
						/>
					</p>
				)}
				{outcome && outcome.notCarried > 0 && (
					<p className="text-sm text-warning">
						<Plural
							value={outcome.notCarried}
							one="# attachment isn't in this backup. An older one may have it."
							other="# attachments aren't in this backup. An older one may have them."
						/>
					</p>
				)}
				{outcome && outcome.unstorable > 0 && (
					// The vault still lists them, but their files went nowhere: the backup file is where
					// they are now, and deleting it would lose them.
					<p className="text-sm text-warning">
						<Plural
							value={outcome.unstorable}
							one="# attachment can't be stored on this device yet. Keep the backup file."
							other="# attachments can't be stored on this device yet. Keep the backup file."
						/>
					</p>
				)}
				<Button
					variant="primary"
					size="none"
					onClick={() => onRestored({ addedNew })}
					className="px-5 py-2.5 text-sm"
				>
					<Trans>Done</Trans>
				</Button>
			</div>
		);
	}

	return (
		<>
			{!picked ? (
				<>
					{busy && (
						<div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
							<Loader2 className="w-4 h-4 animate-spin" />
							<Trans>Reading file…</Trans>
						</div>
					)}
					{error && (
						<p className="text-sm text-destructive text-center">
							<CryptoErrorText message={error} />
						</p>
					)}
					{!busy && (
						<Button
							variant="text"
							size="none"
							onClick={onBack}
							className="mt-4 gap-1.5 px-2 py-1 text-sm"
						>
							<ArrowLeft className="w-3.5 h-3.5" />
							<Trans>Choose another file</Trans>
						</Button>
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
								device.
							</Trans>
						</p>
					)}
					<VaultKeyFields
						input={backupKey}
						passwordLabel={t`Backup's master password`}
						busy={busy}
					/>
					<div className="pt-1 flex flex-wrap items-center justify-between gap-3">
						<Button
							variant="text"
							size="none"
							onClick={onBack}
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
							disabled={busy || !backupKey.secret}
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
		</>
	);
}
