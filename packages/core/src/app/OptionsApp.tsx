import { Plural, Trans } from "@lingui/react/macro";
import { lazy, Suspense, useEffect, useState } from "react";
import type { OptionsScreen } from "../adapters/shell";
import { usePlatform } from "../context/PlatformContext";
import { useVault, VaultProvider } from "../hooks/useVault";
import { useVaultRegistry, VaultRegistryProvider } from "../hooks/useVaultRegistry";
import { nextFreeColor } from "../vault/vault-colors";
import { useHydrateDevFlags } from "./components/DevFlagsModal";
import { DoneMark } from "./components/GlyphHeader";
import { RecoveryCodeDisplay } from "./components/RecoveryCodeDisplay";
import { Button } from "./components/ui/button";
import { ErrorBoundary } from "./ErrorBoundary";
import { pendingFirstColor, setPendingFirstColor } from "./first-vault-color";
import { DisplayProvider } from "./hooks/useDisplay";
import { useSetupFinished } from "./hooks/useSetupFinished";
import { ThemeProvider } from "./hooks/useTheme";
import { LocaleGate } from "./LocaleGate";
import type { NewVaultImport, NewVaultImported } from "./screens/Import/ImportShell";
import { initialSetupMode } from "./screens/VaultSetup/types";
import { VaultSetup, type VaultSetupMode } from "./screens/VaultSetup/VaultSetup";
import { showTint } from "./tint";

// Lazy: the import pipeline + parsers (kdbx/csv) are heavy, so load them on demand. RestoreShell,
// by contrast, only decodes a .bramble blob with deps already in this bundle, so it's imported
// directly - it's the primary "Restore from backup" setup tab and a lazy fetch would lag the click.
const ImportShell = lazy(() =>
	import("./screens/Import/ImportShell").then((m) => ({ default: m.ImportShell })),
);

// `onComplete` lets a single-window host (mobile) return to its main UI instead of
// the "close this tab" terminal screen. When omitted (the extension's options tab),
// the terminal done screen is shown as before.
function SetupShell({
	onComplete,
	mobile,
	initialMode,
}: {
	onComplete?: () => void;
	mobile?: boolean;
	/** The tab to open on: "join" or "restore" from the welcome screen's links. */
	initialMode?: VaultSetupMode;
}) {
	const { shell } = usePlatform();
	const { createVault, startJoin, joining, joinError } = useVault();
	const { vaults } = useVaultRegistry();
	// An import creating its vault: the screen stays as it was when it started (first vault or one
	// more), with no way off it, until the write is done and the emergency code is up.
	const [importing, setImporting] = useState<{ adding: boolean } | null>(null);
	const [imported, setImported] = useState<NewVaultImported | null>(null);
	const adding = importing ? importing.adding : vaults.length > 0;
	const [mode, setMode] = useState<VaultSetupMode>(
		() => initialMode ?? initialSetupMode(location.search),
	);
	// Setting up the first vault in the colour picked for it on the welcome screen.
	useEffect(() => {
		const color = adding ? undefined : pendingFirstColor();
		if (color) showTint(color);
	}, [adding]);
	// The pairing SAS for a join in progress, raised by the sync host once the channel is
	// authenticated and cleared when the join settles either way (so a retry never shows a stale
	// number). Held here rather than in VaultProvider: the setup screen is its only consumer.
	const [joinSas, setJoinSas] = useState<string | null>(null);
	// The emoji form of the same SAS, held alongside rather than derived: the digits are lossy, so
	// the indices have to come from the host that derived them.
	const [joinSasEmoji, setJoinSasEmoji] = useState<number[] | null>(null);
	useEffect(
		() =>
			shell.onSyncEvent((e) => {
				if (e.kind === "sas") {
					setJoinSas(e.sas ?? null);
					setJoinSasEmoji(e.sasEmoji ?? null);
				} else if (e.kind === "joined" || e.kind === "join-error") {
					setJoinSas(null);
					setJoinSasEmoji(null);
				}
			}),
		[shell],
	);
	// "added" = a backup was restored into a new, locked vault (vaults already existed).
	const [done, setDone] = useState<null | "created" | "opened" | "added">(null);
	const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
	useSetupFinished(done !== null);

	const vaultCount = imported?.vaults.length ?? 0;
	if (recoveryCode) {
		return (
			<div className="min-h-screen bg-background flex items-center justify-center p-6">
				<div className="w-full max-w-md">
					<RecoveryCodeDisplay
						code={recoveryCode}
						note={
							vaultCount > 1 ? (
								<Trans>This code opens all {vaultCount} vaults you just made.</Trans>
							) : undefined
						}
						onContinue={() => {
							setRecoveryCode(null);
							// An import's finish says what came in, so it shows on every host.
							if (onComplete && !imported) onComplete();
							else setDone("created");
						}}
					/>
				</div>
			</div>
		);
	}

	if (done) {
		return (
			<div className="min-h-screen bg-background flex items-center justify-center p-6">
				<div className="w-full max-w-xl text-center space-y-3">
					<DoneMark />
					<h1 className="font-heading text-2xl leading-tight">
						{done === "created" && vaultCount > 1 ? (
							<Trans>Vaults ready</Trans>
						) : done === "created" ? (
							<Trans>Vault ready</Trans>
						) : done === "added" ? (
							<Trans>Vault added</Trans>
						) : (
							<Trans>Vault unlocked</Trans>
						)}
					</h1>
					{imported && <ImportedLines imported={imported} />}
					{onComplete ? (
						<Button
							variant="primary"
							size="none"
							onClick={onComplete}
							className="px-5 py-2.5 text-sm"
						>
							<Trans>Done</Trans>
						</Button>
					) : (
						<p className="text-sm text-muted-foreground">
							{done === "added" ? (
								<Trans>
									Open it from the {shell.appName} popup and unlock it with its master password.
								</Trans>
							) : (
								<Trans>You can close this tab and use the {shell.appName} popup.</Trans>
							)}
						</p>
					)}
				</div>
			</div>
		);
	}

	const newColor = adding ? nextFreeColor(vaults.map((v) => v.color)) : undefined;
	const into: NewVaultImport = {
		adding,
		newColor,
		create: async (password, label, color, recoveryCode) => {
			setImporting((now) => now ?? { adding });
			try {
				// A vault after the first takes a colour no other vault has, as one added by hand does.
				const next = vaults.length > 0 ? nextFreeColor(vaults.map((v) => v.color)) : undefined;
				return await createVault(password, label, color ?? next, recoveryCode);
			} catch (e) {
				if (!recoveryCode) setImporting(null);
				throw e;
			}
		},
		onDone: (done) => {
			setImported(done);
			setRecoveryCode(done.recoveryCode);
		},
	};

	return (
		<VaultSetup
			mobile={mobile}
			mode={mode}
			onModeChange={setMode}
			adding={adding}
			vaultCount={vaults.length}
			newColor={newColor}
			// Back to the main app, but only when there's one to return to (adding a vault on a
			// single-window host). First run has no back target; the extension closes the tab instead.
			onBack={adding && onComplete && !importing ? onComplete : undefined}
			onCreate={async (password, label, color) => {
				setRecoveryCode((await createVault(password, label, color)).recoveryCode);
			}}
			onJoin={async (pairingCode, unlock) => {
				await startJoin(pairingCode, unlock);
				setPendingFirstColor(undefined);
				if (onComplete) onComplete();
				else setDone("opened");
			}}
			joining={joining}
			joinError={joinError}
			joinSas={joinSas}
			joinSasEmoji={joinSasEmoji}
			onRestore={({ addedNew }) => {
				setPendingFirstColor(undefined);
				if (onComplete) onComplete();
				else setDone(addedNew ? "added" : "opened");
			}}
			into={into}
			importing={importing !== null}
			onDesktopLinked={() => {
				if (onComplete) onComplete();
				else setDone("opened");
			}}
		/>
	);
}

/** What the vaults set up from an import hold, under their "Vault ready". */
function ImportedLines({ imported: done }: { imported: NewVaultImported }) {
	// Named as on the import screen, so these are its messages.
	const importedTag = done.tag;
	const importedFiles = done.vaults.reduce((n, v) => n + v.files, 0);
	const one = done.vaults.length === 1 ? done.vaults[0] : undefined;
	const imported = one?.imported ?? 0;
	return (
		<>
			{done.error && <p className="text-sm text-warning">{done.error}</p>}
			{one ? (
				done.error ? (
					<p className="text-sm text-muted-foreground">
						<Trans>The vault is empty. Open it and import the file again.</Trans>
					</p>
				) : (
					<p className="text-sm">
						<Trans>Imported {imported} items</Trans>
					</p>
				)
			) : (
				<ul className="text-sm space-y-0.5">
					{done.vaults.map((v, i) => {
						const vaultName = v.name ?? "";
						const itemCount = v.imported;
						return (
							// biome-ignore lint/suspicious/noArrayIndexKey: made in this order, once
							<li key={i}>
								<Plural
									value={itemCount}
									one={`${vaultName}: # item`}
									other={`${vaultName}: # items`}
								/>
							</li>
						);
					})}
				</ul>
			)}
			{done.error && !one && (
				<p className="text-sm text-muted-foreground">
					<Trans>Import the file again for what's missing.</Trans>
				</p>
			)}
			{!done.error && (
				<p className="text-sm">
					<Trans>Search #{importedTag} to find them.</Trans>
				</p>
			)}
			{importedFiles > 0 && (
				<p className="text-sm">
					<Plural
						value={importedFiles}
						one="# attachment came with them."
						other="# attachments came with them."
					/>
				</p>
			)}
			{done.fromFile && (
				<p className="text-sm text-muted-foreground">
					<Trans>Delete the export file once you're done.</Trans>
				</p>
			)}
		</>
	);
}

export default function OptionsApp({
	onComplete,
	mobile,
	screen,
	preferredLocale,
}: {
	onComplete?: () => void;
	mobile?: boolean;
	/** Force a screen (single-window hosts pass this); otherwise read from `?screen=`. */
	screen?: OptionsScreen;
	preferredLocale?: string;
} = {}) {
	// The flags panel's overrides reach this window too: an import reads identityEntries.
	useHydrateDevFlags();
	// `?screen=import` (from Settings) routes to the import flow instead of setup.
	const active = screen ?? new URLSearchParams(window.location.search).get("screen");
	return (
		<ErrorBoundary>
			<DisplayProvider>
				<LocaleGate preferredLocale={preferredLocale}>
					<ThemeProvider>
						<VaultRegistryProvider>
							<VaultProvider>
								{active === "import" || active === "import-backup" ? (
									<Suspense fallback={null}>
										<ImportShell onClose={onComplete} backupOnly={active === "import-backup"} />
									</Suspense>
								) : (
									<SetupShell
										onComplete={onComplete}
										mobile={mobile}
										initialMode={active === "join" || active === "restore" ? active : undefined}
									/>
								)}
							</VaultProvider>
						</VaultRegistryProvider>
					</ThemeProvider>
				</LocaleGate>
			</DisplayProvider>
		</ErrorBoundary>
	);
}
