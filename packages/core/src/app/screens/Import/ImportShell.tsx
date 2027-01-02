import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ArrowLeft, ArrowLeftRight, Import, Loader2, ShieldCheck, Upload } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { MAX_ATTACHMENT_BYTES } from "../../../backup/archive";
import type { BackupAsks, BackupKey } from "../../../backup/open-with";
import { fileSource, type PickFailure, readPickedBackup } from "../../../backup/restore";
import { usePlatform } from "../../../context/PlatformContext";
import { importFromOs } from "../../../exchange";
import { useCryptoErrorMessage } from "../../../hooks/useCryptoErrorMessage";
import {
	exchangeBlockedReason,
	useExchangeAvailability,
} from "../../../hooks/useExchangeAvailability";
import { useFlag } from "../../../hooks/useFlag";
import { type CreatedVault, type EntryData, useVault } from "../../../hooks/useVault";
import { useVaultRegistry } from "../../../hooks/useVaultRegistry";
import type {
	ImportAttachment,
	ImportParserContext,
	ImportProvider,
	PlacedAttachment,
} from "../../../import";
import {
	IMPORT_PROVIDERS,
	type ImportProviderInfo,
	type ImportResult,
	kdbxEntriesToResult,
	tallyByType,
} from "../../../import";
import { BrambleFileError, DamagedAttachmentError } from "../../../import/bramble";
import { ParseCrashed, parseOffThread } from "../../../import/parse-off-thread";
import { tagImport } from "../../../import/tag-import";
import type { FileRecord } from "../../../sync/entries-payload";
import { splitAlreadyImported } from "../../../vault/entry-identity";
import {
	AttachmentEntryGoneError,
	importedFileName,
	overAttachmentLimit,
	plaintextSize,
} from "../../../vault/file-mutations";
import { importTag } from "../../../vault/tags";
import type { VaultColor } from "../../../vault/vault-colors";
import { FilePickerRow } from "../../components/FilePickerRow";
import { DoneMark } from "../../components/GlyphHeader";
import { LIST_ROW, RowTile } from "../../components/list-row";
import { StateScreen } from "../../components/StateScreen";
import { Button } from "../../components/ui/button";
import { cn } from "../../components/ui/utils";
import { VaultChoiceList } from "../../components/VaultChoiceList";
import { leaveVault } from "../../entry-save";
import { useCanAddFiles } from "../../hooks/useCanAddFiles";
import { useSetupFinished } from "../../hooks/useSetupFinished";
import { PasswordCard } from "../VaultSetup/components/PasswordCard";
import type { VaultSetupFormValues } from "../VaultSetup/types";
import { BrambleUnlock } from "./components/BrambleUnlock";
import { Header } from "./components/Header";
import { KdbxUnlock } from "./components/KdbxUnlock";
import { ImportEmbedded, Shell } from "./components/Shell";
import { UnlockGate } from "./components/UnlockGate";
import { VaultChoices } from "./components/VaultChoices";
import { useNewVaultWrite } from "./useNewVaultWrite";
import { countLine } from "./util/count-line";
import { kdbxErrorMessage } from "./util/kdbx-error";
import { keptVaults, plannedVaults, splitEachVault } from "./util/source-vaults";

// File-size ceiling for any import, against OOM from a hostile or corrupt file. The same 200 MB
// the zip importers and KeePass allow decompressed: a 1Password export with its documents ran
// past 50 MB (#320). The whole file is held in memory a few times over until imports stream.
const MAX_IMPORT_FILE_MB = 200;
const MAX_IMPORT_FILE_BYTES = MAX_IMPORT_FILE_MB * 1024 * 1024;
const ATTACHMENT_LIMIT_MB = Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024));

/** An import's file a vault can take. A backup's comes already sealed, from a vault that took it. */
const fitsVault = (a: ImportAttachment) =>
	a.source.kind === "sealed" || !overAttachmentLimit(a.source, a.size);

/** A vault set up from an import is new and empty, whichever vault is open: nothing in it to match. */
const NOTHING_HELD: EntryData[] = [];
const NO_FILES: FileRecord[] = [];

/** An import that creates the vault it goes into (vault setup's "Restore or import"). */
export interface NewVaultImport {
	/** Vaults exist already: the new one gets a name and a colour, as any added vault does. */
	adding: boolean;
	/** The colour an added vault starts in. */
	newColor?: VaultColor;
	/** Create a vault, from the master-password form under the preview. An export with several
	 * vaults makes one each, the later ones under the first one's `recoveryCode`. */
	create: (
		password: string,
		label: string,
		color: VaultColor | undefined,
		recoveryCode?: string,
	) => Promise<CreatedVault>;
	/** The vaults exist and the import ran. Called once, also when a write failed (`error`): the
	 * vaults made are there either way, and their emergency code has to be shown. */
	onDone: (done: NewVaultImported) => void;
}

export interface NewVaultImported {
	/** The one code every vault the import made opens with. */
	recoveryCode: string;
	/** Each vault made, in order: the export's name for it, and what went in. */
	vaults: { name?: string; imported: number; files: number }[];
	/** The tag the imported items carry, without its #. */
	tag: string;
	/** Why the import stopped: the last vault made holds nothing, and any after it weren't made. */
	error?: string;
}

/** Import wizard: pick a provider, parse/decrypt the file, preview, then write into the vault.
 * `onClose` (single-window hosts like mobile) returns to the app; the extension opens import
 * in its own tab and passes nothing. `backupOnly` is Settings' "Import a backup": the .bramble
 * route, which the plain import screen leaves out. `into` imports into a vault this creates,
 * inside the setup screen, with `leading` as the list's first row. */
export function ImportShell(props: ImportShellProps = {}) {
	return (
		<ImportEmbedded.Provider value={props.into !== undefined}>
			<ImportFlow {...props} />
		</ImportEmbedded.Provider>
	);
}

interface ImportShellProps {
	onClose?: () => void;
	backupOnly?: boolean;
	into?: NewVaultImport;
	leading?: ReactNode;
}

function ImportFlow({ onClose, backupOnly = false, into, leading }: ImportShellProps) {
	const {
		ready,
		hasVault,
		isLocked,
		opening,
		vaultOpen,
		switchVault,
		importEntries,
		openBrambleFile,
		entries,
		files,
		describeFile,
	} = useVault();
	// What the file is checked against: the vault it goes into, or each of the new ones.
	const intoNew = into !== undefined;
	const held = intoNew ? NOTHING_HELD : entries;
	const heldFiles = intoNew ? NO_FILES : files;
	const splitImport = useCallback(
		(res: ImportResult) =>
			intoNew ? splitEachVault(res) : splitAlreadyImported(held, res.imported),
		[intoNew, held],
	);
	const { shell, crypto, exchange } = usePlatform();
	const { vaults, activeId } = useVaultRegistry();
	const { t } = useLingui();
	const [provider, setProvider] = useState<ImportProviderInfo | null>(null);
	const [result, setResult] = useState<ImportResult | null>(null);
	const [imported, setImported] = useState<number | null>(null);
	const [importedFiles, setImportedFiles] = useState(0);
	const [importedTag, setImportedTag] = useState("");
	useSetupFinished(imported !== null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	// Encrypted .kdbx or .bramble picked, awaiting its password. Kept as the file, not its bytes:
	// a backup with attachments can be any size, and is read a piece at a time.
	const [kdbxPending, setKdbxPending] = useState<{
		provider: ImportProviderInfo;
		file: File;
		/** What opens it, for a .bramble. */
		asks?: BackupAsks;
	} | null>(null);
	// The files an import brings, placed on their entries, and what holds a KeePass import's until
	// then: they are the database's attachments in the clear, so they go as soon as they are
	// sealed, or as soon as the import is abandoned.
	const [attachments, setAttachments] = useState<PlacedAttachment[]>([]);
	// Where this browser can't add files (see useCanAddFiles), the file's attachments stay out, counted.
	const canAddFiles = useCanAddFiles();
	const [skippedFiles, setSkippedFiles] = useState(0);
	// Files over what a vault takes: left out, counted, and the rest of the file still comes in.
	const [oversizedFiles, setOversizedFiles] = useState(0);
	const releaseRef = useRef<(() => Promise<void>) | null>(null);
	const release = useCallback(() => {
		const drop = releaseRef.current;
		releaseRef.current = null;
		void drop?.().catch(() => {});
	}, []);
	useEffect(() => release, [release]);
	// The file being parsed, in its worker: leaving the screen or picking another file ends it.
	const parsing = useRef<AbortController | null>(null);
	useEffect(() => () => parsing.current?.abort(), []);
	// A lock clears what an import unpacked, so a preview that outlived one would offer files
	// that are gone. Start over instead, and say why.
	useEffect(() => {
		// A new vault's import holds nothing a lock clears: there is no vault yet to lock.
		if (into || !isLocked || !releaseRef.current) return;
		release();
		setResult(null);
		setProvider(null);
		setAttachments([]);
		setError(t`The vault locked. Open the file again to import its attachments.`);
	}, [into, isLocked, release, t]);

	// The OS-transfer card shows wherever the build has the plugin; when this particular
	// device can't transfer, the card says why instead of disappearing.
	const availability = useExchangeAvailability();
	const exchangeBlocked = exchangeBlockedReason(availability);
	// A .bramble comes in only through Settings' "Import a backup", so it isn't offered twice.
	const providers = IMPORT_PROVIDERS.filter((p) =>
		backupOnly ? p.id === "bramble" : p.id !== "bramble" && (!p.viaSystem || exchange),
	);

	// The OS opens this screen only because a transfer is already in flight, so claim it and
	// go straight to the preview. Showing the provider list first would ask the user to pick a
	// source they have already picked. Claims nothing when no transfer is waiting (the normal
	// case, when the user opened Import themselves), and then the list is exactly right.
	// Is a transfer waiting? Peeked (not claimed) so the destination can be settled first.
	// The claim below waits for the answer: on an app that is already unlocked it would
	// otherwise win the race and import into the restored vault before we knew to ask which
	// vault the user wanted.
	const [transferPending, setTransferPending] = useState(false);
	const [chosenVault, setChosenVault] = useState<string | null>(null);
	const needsVaultChoice = transferPending && vaults.length > 1 && chosenVault === null;
	useEffect(() => {
		// Setup picks its own source; a transfer waiting goes to a vault that exists.
		if (!exchange || into) return;
		void exchange
			.hasPendingImport()
			.then(setTransferPending)
			.catch(() => {});
	}, [exchange, into]);
	// One that comes later, while this screen is open, goes the same way: its vault is asked for.
	const takeTransfer = useCallback(() => {
		setChosenVault(null);
		setTransferPending(true);
	}, []);
	// Not over something being read or reviewed: the transfer waits for its card to be tapped.
	const occupied = useRef(false);
	occupied.current = busy || result !== null || kdbxPending !== null;
	useEffect(() => {
		if (!exchange || into) return;
		return exchange.onImportAvailable(() => {
			if (!occupied.current) takeTransfer();
		});
	}, [exchange, into, takeTransfer]);

	// Crypto the importers may need: converting a foreign passkey key runs in the Rust core.
	const identities = useFlag("identityEntries");
	const parserContext = useMemo<ImportParserContext>(
		() => ({ passkeyImportPkcs8: (b64) => crypto.passkeyImportPkcs8(b64), identities }),
		[crypto, identities],
	);

	// Re-importing the same file is the common accident (github issue #39), so drop what the
	// vault already holds before the preview rather than after the write. Counted, never silent.
	const [duplicates, setDuplicates] = useState(0);
	// The same credential in another manager's shape: kept out unless the user asks for it.
	const [heldBack, setHeldBack] = useState<EntryData[]>([]);
	const [passwordDiffers, setPasswordDiffers] = useState(0);
	// The previewed file as parsed, before the split, so held-back entries can be placed again.
	const source = useRef<ImportResult | null>(null);
	// The export's vaults the user left out, by their place in `result.vaults`.
	const [left, setLeft] = useState<ReadonlySet<number>>(() => new Set());
	const showResult = useCallback(
		(res: ImportResult, placed: PlacedAttachment[] = []) => {
			const parts = splitImport(res);
			source.current = res;
			setLeft(new Set());
			setDuplicates(parts.duplicates + (res.alreadyHere ?? 0));
			setHeldBack(parts.likelyDuplicates);
			setPasswordDiffers(parts.passwordDiffers);
			setAttachments(placed);
			setSkippedFiles(canAddFiles ? 0 : (res.attachments?.length ?? 0));
			setOversizedFiles(
				canAddFiles ? (res.attachments ?? []).filter((a) => !fitsVault(a)).length : 0,
			);
			const offered = parts.fresh.length + parts.likelyDuplicates.length + placed.length;
			if (offered > 0) {
				setResult({ ...res, imported: parts.fresh, byType: tallyByType(parts.fresh) });
			}
			return offered;
		},
		[splitImport, canAddFiles],
	);

	// Each file follows its entry: onto the copy kept of an entry the file repeats, or, for one
	// the vault already holds, onto that entry. That is what lets re-importing a database bring
	// the files an earlier import could not, unless that entry already has them. A held-back
	// entry counts as the one it resembles until the user imports it anyway.
	const placeAttachments = useCallback(
		async (res: ImportResult, withHeldBack = false): Promise<PlacedAttachment[]> => {
			if (!canAddFiles) return [];
			const { sameAs, resembles } = splitImport(res);
			const placed: PlacedAttachment[] = [];
			for (const { entry, ...as } of (res.attachments ?? []).filter(fitsVault)) {
				// A name an attach would refuse is made one it takes, so one odd name can't stop the import.
				const file = as.source.kind === "sealed" ? as : { ...as, name: importedFileName(as.name) };
				let to = typeof entry === "string" ? entry : (sameAs.get(entry) ?? entry);
				if (typeof to !== "string" && !withHeldBack) to = resembles.get(to) ?? to;
				if (typeof to !== "string") {
					placed.push({ ...file, onto: { item: to } });
					continue;
				}
				let present = false;
				for (const kept of heldFiles) {
					if (kept.entryId !== to || plaintextSize(kept.size) !== file.size) continue;
					if ((await describeFile(kept).catch(() => null))?.name === file.name) {
						present = true;
						break;
					}
				}
				if (!present) placed.push({ ...file, onto: { entryId: to } });
			}
			return placed;
		},
		[splitImport, heldFiles, describeFile, canAddFiles],
	);
	// For a file that offers nothing new. Where files can't be added, its attachments may have
	// been all that was new.
	const nothingNew = (res: ImportResult) =>
		!canAddFiles && res.attachments?.length
			? t`Only the attachments in this file are new. Link this browser to the Bramble desktop app to add them.`
			: res.attachments?.some((a) => !fitsVault(a))
				? t`The only new things in this file are attachments over ${ATTACHMENT_LIMIT_MB} MB, which a vault can't hold.`
				: t`Everything in this file is already in your vault.`;
	const importHeldBack = async () => {
		setResult((r) => {
			if (!r) return r;
			const imported = [...r.imported, ...heldBack];
			return { ...r, imported, byType: tallyByType(imported) };
		});
		setHeldBack([]);
		if (source.current?.attachments?.length) {
			setAttachments(await placeAttachments(source.current, true));
		}
	};

	useEffect(() => {
		// The transfer is read against what is loaded, so only once that is the destination: a vault
		// picked below opens only after the one that was open has locked.
		if (!exchange || !ready || !vaultOpen) return;
		// Only one known to be waiting, and once its destination is settled.
		if (!transferPending || needsVaultChoice) return;
		if (chosenVault !== null && chosenVault !== activeId) return;
		setTransferPending(false);
		void (async () => {
			setBusy(true);
			try {
				const res = await importFromOs(exchange, parserContext);
				const card = IMPORT_PROVIDERS.find((p) => p.viaSystem);
				if (res && res.imported.length > 0 && card && showResult(res) > 0) {
					setProvider(card);
				}
			} catch {
				// Fall through to the provider list rather than blocking it behind an error the
				// user can do nothing about; the card is still there to retry.
			} finally {
				setBusy(false);
			}
		})();
	}, [
		exchange,
		ready,
		vaultOpen,
		transferPending,
		needsVaultChoice,
		chosenVault,
		activeId,
		parserContext,
		showResult,
	]);

	// Said once for both writes: into the open vault, and into one setup just created.
	const importFailure = useCallback(
		(err: unknown) =>
			err instanceof DamagedAttachmentError
				? t`An attachment in this backup is damaged, so nothing was imported. You can still restore it as a separate vault.`
				: err instanceof AttachmentEntryGoneError
					? t`An entry these attachments go on was deleted on another device, so nothing was imported. Choose the file again.`
					: err instanceof Error
						? err.message
						: t`Couldn't write to the vault.`,
		[t],
	);

	// What the preview offers, less the export's vaults the user left out.
	const kept = useMemo(
		() => (result ? keptVaults(result, attachments, left) : null),
		[result, attachments, left],
	);
	// Setup's import: the master-password form under the preview creates the vaults it goes into.
	const form = useForm<VaultSetupFormValues>({
		defaultValues: { masterPassword: "", confirmPassword: "", label: "" },
	});
	const cryptoError = useCryptoErrorMessage();
	const [createError, setCreateError] = useState<string | null>(null);
	const newVaults = useNewVaultWrite({
		into,
		vaultOpen,
		activeId,
		importEntries,
		release,
		failure: importFailure,
	});

	// Wait for hydration before rendering, else we flash the wrong state.
	if (!ready || opening) {
		return (
			<Shell onClose={onClose}>
				<div className="flex justify-center py-12">
					<Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
				</div>
			</Shell>
		);
	}

	// An inbound transfer with more than one vault: ask where it lands. The launch-time picker
	// is skipped when the OS opens us here, and the registry restores whichever vault was used
	// last, so without this the credentials would silently go to "the last one you opened"
	// rather than the one the user meant.
	if (needsVaultChoice) {
		return (
			<Shell onClose={onClose}>
				<Header subtitle={t`Choose the vault these items should go into`} />
				<VaultChoiceList
					onSelect={async (id) => {
						setChosenVault(id);
						if (id === activeId) return;
						// Lock the open vault first, so nothing is read against it.
						const left = await leaveVault(() => switchVault(id)).catch(() => false);
						if (!left) setChosenVault(null);
					}}
				/>
			</Shell>
		);
	}

	if (!hasVault && !into) {
		return (
			<Shell onClose={onClose}>
				<StateScreen
					icon={Import}
					title={<Trans>You need a vault first</Trans>}
					text={<Trans>Set up your {shell.appName} vault, then come back to import.</Trans>}
					actions={
						<Button
							variant="primary"
							onClick={() => window.location.assign(window.location.pathname)}
						>
							<Trans>Set up a vault</Trans>
						</Button>
					}
				/>
			</Shell>
		);
	}

	// Ahead of the lock check: a finished import needs no vault, so a lock doesn't cover its summary.
	if (imported !== null) {
		return (
			<Shell onClose={onClose}>
				<div className="text-center space-y-3">
					<DoneMark />
					<h1 className="font-heading text-2xl leading-tight">
						{imported > 0 ? (
							<Trans>Imported {imported} items</Trans>
						) : (
							<Plural value={importedFiles} one="Added # attachment" other="Added # attachments" />
						)}
					</h1>
					{imported > 0 && (
						<p className="text-sm">
							<Trans>Search #{importedTag} to find them.</Trans>
						</p>
					)}
					{imported > 0 && importedFiles > 0 && (
						<p className="text-sm">
							<Plural
								value={importedFiles}
								one="# attachment came with them."
								other="# attachments came with them."
							/>
						</p>
					)}
					<p className="text-sm text-muted-foreground">
						{provider?.viaSystem || provider?.id === "bramble" ? (
							// No plain-text file to delete: the OS moved the payload app to app, or the file is encrypted.
							<Trans>They're in your vault now.</Trans>
						) : (
							<Trans>They're in your vault now. Delete the export file.</Trans>
						)}
					</p>
					{onClose && (
						<Button variant="primary" size="none" onClick={onClose} className="px-5 py-2.5 text-sm">
							<Trans>Done</Trans>
						</Button>
					)}
				</div>
			</Shell>
		);
	}

	if (isLocked && !into) return <UnlockGate />;

	const brambleFailure = (reason: PickFailure) => {
		switch (reason) {
			case "damaged":
				return t`This backup can't be read. It may be damaged, or not a Bramble backup.`;
			case "no-way-in":
				return t`This backup has no master password or emergency code, so it can't be opened here.`;
			case "not-a-backup":
				return t`That doesn't look like a Bramble export (.bramble) file.`;
		}
	};

	const onFile = async (p: ImportProviderInfo, file: File | undefined) => {
		if (!file) return;
		setError(null);
		setBusy(true);
		parsing.current?.abort();
		const parse = new AbortController();
		parsing.current = parse;
		try {
			// A .bramble backup carries its attachments; only its vault is ever read whole, and
			// that has its own ceiling (see openBackup).
			if (p.id !== "bramble" && file.size > MAX_IMPORT_FILE_BYTES) {
				const sizeMb = (file.size / 1024 / 1024).toFixed(1);
				setError(t`This file is too large to import (${sizeMb} MB; max ${MAX_IMPORT_FILE_MB} MB).`);
				return;
			}
			// Encrypted .kdbx or .bramble: keep the file, collect the password in the next step.
			if (p.needsCredential) {
				let asks: BackupAsks | undefined;
				if (p.id === "bramble") {
					const read = await readPickedBackup(fileSource(file));
					if (!read.ok) {
						setError(brambleFailure(read.reason));
						return;
					}
					asks = read.picked.asks;
				}
				setKdbxPending({ provider: p, file, asks });
				return;
			}
			const raw = p.reads === "text" ? await file.text() : new Uint8Array(await file.arrayBuffer());
			const res = await parseOffThread(p.id as ImportProvider, raw, parserContext, parse.signal);
			if (res.imported.length === 0) {
				// Distinguish an empty file from one where all items failed validation.
				const noun = res.skipped === 1 ? t`item` : t`items`;
				setError(
					res.skipped > 0
						? t`This file held ${res.skipped} ${noun}, but none matched a supported format.`
						: t`No importable items were found in this file.`,
				);
				return;
			}
			if (showResult(res, await placeAttachments(res)) === 0) {
				setError(nothingNew(res));
				return;
			}
			setProvider(p);
		} catch (err) {
			if (parse.signal.aborted) return;
			setError(
				err instanceof Error && !(err instanceof ParseCrashed)
					? err.message
					: t`Couldn't read this file.`,
			);
		} finally {
			// A newer file took over: the screen is its to settle.
			if (parsing.current === parse) {
				parsing.current = null;
				setBusy(false);
			}
		}
	};

	// Pull an OS-delivered transfer (FIDO CXP). The other app starts it and the OS launches us,
	// so most of the time there is nothing waiting and we say so rather than failing.
	const onSystemTransfer = async (p: ImportProviderInfo) => {
		if (!exchange) return;
		setError(null);
		setBusy(true);
		try {
			if (!into && vaults.length > 1 && (await exchange.hasPendingImport())) {
				takeTransfer();
				return;
			}
			const res = await importFromOs(exchange, parserContext);
			if (!res) {
				setError(
					t`No transfer is waiting. Start one from the other app and pick ${shell.appName}.`,
				);
				return;
			}
			if (res.imported.length === 0) {
				setError(t`That transfer didn't contain anything we could import.`);
				return;
			}
			if (showResult(res) === 0) {
				setError(t`Everything in that transfer is already in your vault.`);
				return;
			}
			setProvider(p);
		} catch (err) {
			setError(err instanceof Error ? err.message : t`Couldn't read that transfer.`);
		} finally {
			setBusy(false);
		}
	};

	// Open the pending file in WASM, then preview. Throws a friendly message (caught by
	// KdbxUnlock or BrambleUnlock) so a wrong password keeps the user on this step.
	const openPending = async (open: () => Promise<ImportResult>) => {
		if (!kdbxPending) return;
		try {
			const res = await open();
			// A backup of this vault may bring nothing but files, or nothing it doesn't already have.
			if (res.imported.length === 0 && !res.alreadyHere && !res.attachments?.length) {
				throw new Error(t`No importable items were found in this database.`);
			}
			if (showResult(res, await placeAttachments(res)) === 0) throw new Error(nothingNew(res));
		} catch (e) {
			release();
			throw e;
		}
		setProvider(kdbxPending.provider);
		setKdbxPending(null);
	};

	const openKdbxFile = async (password: string, keyfile?: File) => {
		if (!kdbxPending) throw new Error("no pending file");
		if (keyfile && keyfile.size > MAX_IMPORT_FILE_BYTES) {
			const sizeMb = (keyfile.size / 1024 / 1024).toFixed(1);
			throw new Error(t`This key file is too large (${sizeMb} MB; max ${MAX_IMPORT_FILE_MB} MB).`);
		}
		try {
			const opened = await crypto.openKdbx({
				file: new Uint8Array(await kdbxPending.file.arrayBuffer()),
				password,
				keyfile: keyfile?.size ? new Uint8Array(await keyfile.arrayBuffer()) : undefined,
			});
			releaseRef.current = opened.release;
			return await kdbxEntriesToResult(opened, parserContext);
		} catch (err) {
			throw new Error(kdbxErrorMessage(err));
		}
	};

	// Bramble's own format: an export, or a full backup, which merges like any other import rather
	// than becoming a vault of its own. Entries come back already normalized, so unlike every
	// foreign format there is nothing to map: passkeys and password history ride along untouched.
	const openBramble = async (key: BackupKey): Promise<ImportResult> => {
		if (!kdbxPending) throw new Error("no pending file");
		let res: ImportResult | null;
		try {
			res = await openBrambleFile(fileSource(kdbxPending.file), key);
		} catch (e) {
			if (!(e instanceof BrambleFileError)) throw e;
			throw new Error(brambleFailure(e.reason));
		}
		// null is a wrong password, distinct from a file this can't read at all.
		if (res === null) {
			throw new Error(
				"emergencyCode" in key
					? t`Incorrect emergency code`
					: t`That password didn't open the file.`,
			);
		}
		return res;
	};

	const runImport = async () => {
		if (!kept) return;
		setBusy(true);
		setError(null);
		try {
			const now = new Date();
			const tagged = tagImport(kept.result.imported, kept.attachments, now);
			await importEntries(tagged.items, tagged.attachments);
			setImportedTag(importTag(now));
			setImported(kept.result.imported.length);
			setImportedFiles(kept.attachments.length);
			release();
		} catch (err) {
			setError(importFailure(err));
		} finally {
			setBusy(false);
		}
	};

	const plan = into && kept ? plannedVaults(kept.result, kept.attachments) : [];
	const createAndImport = async ({ masterPassword, label, color }: VaultSetupFormValues) => {
		if (!into || plan.length === 0) return;
		setCreateError(null);
		setBusy(true);
		try {
			// One vault takes the name typed for it, else the export's; several keep the export's.
			const first = plan.length === 1 ? label.trim() || plan[0]?.name : plan[0]?.name;
			await newVaults.start(
				plan,
				masterPassword,
				first ?? "",
				into.adding ? (color ?? into.newColor) : undefined,
			);
		} catch (e) {
			setCreateError(cryptoError(e));
			setBusy(false);
		}
	};

	const chooseAnother = () => {
		release();
		setResult(null);
		setAttachments([]);
		setProvider(null);
		setError(null);
		setCreateError(null);
		setLeft(new Set());
	};

	if (result && provider && kept) {
		const shown = kept.result;
		const placed = kept.attachments;
		const vaultCount = plan.length;
		return (
			<Shell onClose={onClose}>
				<Header subtitle={t`Review what we found in your ${provider.label} export`} />
				<div>
					<div className="space-y-3">
						<div className="flex items-center gap-2.5">
							<ShieldCheck className="w-5 h-5 text-tint-ink shrink-0" />
							<p className="text-base">
								{shown.imported.length > 0 ? (
									<Trans>
										<span className="font-semibold">{shown.imported.length}</span> items ready to
										import
									</Trans>
								) : (
									<Trans>Attachments ready to add to entries you already have</Trans>
								)}
							</p>
						</div>
						{shown.imported.length > 0 && (
							<p className="text-xs text-muted-foreground">
								{countLine(shown, placed.filter((p) => "item" in p.onto).length)}
							</p>
						)}
						<AttachmentsLine placed={placed} />
						{provider.viaSystem && (
							// Apple's transfer has no kind for files (#321).
							<p className="text-xs text-muted-foreground">
								<Trans>
									Attachments don't come with a transfer. Import an export file to bring them.
								</Trans>
							</p>
						)}
						{skippedFiles > 0 && (
							<p className="text-xs text-muted-foreground">
								<Plural
									value={skippedFiles}
									one="# attachment is left out. Link this browser to the Bramble desktop app to add files."
									other="# attachments are left out. Link this browser to the Bramble desktop app to add files."
								/>
							</p>
						)}
						{oversizedFiles > 0 && (
							<p className="text-xs text-warning">
								<Plural
									value={oversizedFiles}
									one={`# attachment in this file is over ${ATTACHMENT_LIMIT_MB} MB, so it's left out.`}
									other={`# attachments in this file are over ${ATTACHMENT_LIMIT_MB} MB, so they're left out.`}
								/>
							</p>
						)}
						{!!result.leftOut?.items && (
							<p className="text-xs text-warning">
								<Plural
									value={result.leftOut.items}
									one="# item in this backup can't be read, so it's left out."
									other="# items in this backup can't be read, so they're left out."
								/>
							</p>
						)}
						{!!result.leftOut?.attachments && (
							<p className="text-xs text-warning">
								<Plural
									value={result.leftOut.attachments}
									one="# attachment in this backup can't be read, so it's left out."
									other="# attachments in this backup can't be read, so they're left out."
								/>
							</p>
						)}
						{duplicates > 0 && (
							<p className="text-xs text-muted-foreground">
								<Trans>{duplicates} more are already in your vault.</Trans>
							</p>
						)}
						{heldBack.length > 0 && (
							<div className="space-y-2">
								<p className="text-xs text-muted-foreground">
									<Trans>{heldBack.length} more look like entries you already have.</Trans>
								</p>
								<Button variant="secondary" size="sm" onClick={importHeldBack} disabled={busy}>
									<Trans>Import them anyway</Trans>
								</Button>
							</div>
						)}
						{passwordDiffers > 0 && (
							<p className="text-xs text-muted-foreground">
								<Trans>
									{passwordDiffers} match an entry you already have, but with a different password.
									They will be added as new entries.
								</Trans>
							</p>
						)}
						{result.warnings.length > 0 && (
							<ul className="text-xs text-warning space-y-1 list-disc ps-4">
								{result.warnings.slice(0, 8).map((w) => (
									<li key={w}>{w}</li>
								))}
								{result.warnings.length > 8 && (
									<li>
										<Trans>…and {result.warnings.length - 8} more</Trans>
									</li>
								)}
							</ul>
						)}
						{result.vaults && (
							<VaultChoices
								vaults={result.vaults}
								offered={new Set(result.imported)}
								left={left}
								onChange={setLeft}
								intoNew={!!into}
								disabled={busy}
							/>
						)}
						{error && <p className="text-xs text-destructive">{error}</p>}
					</div>
					{into ? (
						// The preview's own action is creating the vaults that hold it.
						<div className="mt-5 pt-4 border-t border-border space-y-3">
							{plan.length > 1 && (
								<p className="text-xs text-muted-foreground">
									<Trans>
										All {vaultCount} vaults get the master password you set here, and one emergency
										code.
									</Trans>
								</p>
							)}
							<PasswordCard
								form={form}
								busy={busy}
								submitError={createError}
								onSubmit={createAndImport}
								showName={into.adding && plan.length === 1}
								defaultColor={into.newColor}
								disabled={plan.length === 0}
							/>
							<Button
								variant="text"
								size="none"
								onClick={chooseAnother}
								disabled={busy}
								className="gap-1.5 px-2 py-1 text-sm"
							>
								<ArrowLeft className="w-3.5 h-3.5" />
								<Trans>Choose another file</Trans>
							</Button>
						</div>
					) : (
						<div className="mt-5 pt-4 border-t border-border flex items-center justify-between gap-3">
							<Button
								variant="text"
								size="none"
								onClick={chooseAnother}
								disabled={busy}
								className="gap-1.5 px-2 py-1 text-sm"
							>
								<ArrowLeft className="w-3.5 h-3.5" />
								<Trans>Choose another file</Trans>
							</Button>
							<Button
								variant="primary"
								size="none"
								className="px-4 py-2 text-sm font-semibold"
								onClick={runImport}
								disabled={busy || (shown.imported.length === 0 && placed.length === 0)}
							>
								{busy ? (
									<>
										<Loader2 className="w-3.5 h-3.5 animate-spin" />
										<Trans>Importing…</Trans>
									</>
								) : shown.imported.length > 0 ? (
									<Trans>Import {shown.imported.length} items</Trans>
								) : (
									<Plural value={placed.length} one="Add # attachment" other="Add # attachments" />
								)}
							</Button>
						</div>
					)}
				</div>
			</Shell>
		);
	}

	if (kdbxPending) {
		const onBack = () => {
			setKdbxPending(null);
			setError(null);
		};
		return kdbxPending.asks ? (
			<BrambleUnlock
				asks={kdbxPending.asks}
				onOpen={(key) => openPending(() => openBramble(key))}
				onBack={onBack}
			/>
		) : (
			<KdbxUnlock
				providerLabel={kdbxPending.provider.label}
				onOpen={(password, keyfile) => openPending(() => openKdbxFile(password, keyfile))}
				onBack={onBack}
			/>
		);
	}

	return (
		<Shell onClose={onClose}>
			{!into && (
				<Header
					subtitle={
						backupOnly
							? t`Add an encrypted .bramble backup or export to this vault. Does not replace on conflict.`
							: t`Bring your logins, cards and notes over from another manager`
					}
				/>
			)}
			<div className="border-t border-border">
				{leading}
				{providers.map((p) =>
					p.viaSystem ? (
						<button
							key={p.id}
							type="button"
							disabled={busy || exchangeBlocked !== null}
							onClick={() => void onSystemTransfer(p)}
							className={cn(LIST_ROW, "disabled:opacity-60 disabled:cursor-default")}
						>
							<RowTile>
								<ArrowLeftRight className="w-4 h-4" />
							</RowTile>
							<div className="min-w-0 flex-1">
								<p className="text-base font-semibold leading-tight">{p.label}</p>
								<p className="text-xs leading-snug text-muted-foreground">
									{exchangeBlocked ?? p.blurb}
								</p>
							</div>
						</button>
					) : (
						<FilePickerRow
							key={p.id}
							accept={p.accept}
							icon={p.label.charAt(0).toUpperCase()}
							iconName={p.label}
							title={p.label}
							subtitle={p.blurb}
							trailing={<Upload className="flex-none w-4 h-4 text-muted-foreground" />}
							onPick={(file) => onFile(p, file)}
						/>
					),
				)}
			</div>
			{busy && (
				<div className="flex items-center justify-center gap-2 mt-4 text-sm text-muted-foreground">
					<Loader2 className="w-4 h-4 animate-spin" />
					<Trans>Reading file…</Trans>
				</div>
			)}
			{error && <p className="text-sm text-destructive text-center mt-4">{error}</p>}
		</Shell>
	);
}

/** Files for entries already here; those for new items are counted in the summary line. */
function AttachmentsLine({ placed }: { placed: PlacedAttachment[] }) {
	const toExisting = placed.filter((p) => !("item" in p.onto)).length;
	if (toExisting === 0) return null;
	return (
		<p className="text-xs text-muted-foreground">
			<Plural
				value={toExisting}
				one="# attachment will be added to an entry you already have."
				other="# attachments will be added to entries you already have."
			/>
		</p>
	);
}
