import { Trans } from "@lingui/react/macro";
import { lazy, Suspense, useEffect, useState } from "react";
import type { OptionsScreen } from "../adapters/shell";
import { usePlatform } from "../context/PlatformContext";
import { useVault, VaultProvider } from "../hooks/useVault";
import { useVaultRegistry, VaultRegistryProvider } from "../hooks/useVaultRegistry";
import { nextFreeColor } from "../vault/vault-colors";
import { useHydrateDevFlags } from "./components/DevFlagsModal";
import { DoneMark } from "./components/GlyphHeader";
import { RecoveryCodeDisplay } from "./components/RecoveryCodeDisplay";
import { ErrorBoundary } from "./ErrorBoundary";
import { pendingFirstColor, setPendingFirstColor } from "./first-vault-color";
import { DisplayProvider } from "./hooks/useDisplay";
import { useSetupFinished } from "./hooks/useSetupFinished";
import { ThemeProvider } from "./hooks/useTheme";
import { LocaleGate } from "./LocaleGate";
import { RestoreShell } from "./screens/Restore/RestoreShell";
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
	/** The tab to open on: "join" from the welcome screen's link. */
	initialMode?: VaultSetupMode;
}) {
	const { shell } = usePlatform();
	const { createVault, startJoin, joining, joinError } = useVault();
	const { vaults } = useVaultRegistry();
	const adding = vaults.length > 0;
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
	// "added" = a backup was restored isnto a new, locked vault (vaults already existed).
	const [done, setDone] = useState<null | "created" | "opened" | "added">(null);
	const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
	useSetupFinished(done !== null);

	if (recoveryCode) {
		return (
			<div className="min-h-screen bg-background flex items-center justify-center p-6">
				<div className="w-full max-w-md">
					<RecoveryCodeDisplay
						code={recoveryCode}
						onContinue={() => {
							setRecoveryCode(null);
							if (onComplete) onComplete();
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
						{done === "created" ? (
							<Trans>Vault ready</Trans>
						) : done === "added" ? (
							<Trans>Vault added</Trans>
						) : (
							<Trans>Vault unlocked</Trans>
						)}
					</h1>
					<p className="text-sm text-muted-foreground">
						{done === "added" ? (
							<Trans>
								Open it from the {shell.appName} popup and unlock it with its master password.
							</Trans>
						) : (
							<Trans>You can close this tab and use the {shell.appName} popup.</Trans>
						)}
					</p>
				</div>
			</div>
		);
	}

	return (
		<VaultSetup
			mobile={mobile}
			mode={mode}
			onModeChange={setMode}
			adding={adding}
			vaultCount={vaults.length}
			newColor={adding ? nextFreeColor(vaults.map((v) => v.color)) : undefined}
			// Back to the main app, but only when there's one to return to (adding a vault on a
			// single-window host). First run has no back target; the extension closes the tab instead.
			onBack={adding && onComplete ? onComplete : undefined}
			onCreate={async (password, label, color) => {
				setRecoveryCode(await createVault(password, label, color));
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
			onDesktopLinked={() => {
				if (onComplete) onComplete();
				else setDone("opened");
			}}
		/>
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
								) : active === "restore" ? (
									<RestoreShell onClose={onComplete} />
								) : (
									<SetupShell
										onComplete={onComplete}
										mobile={mobile}
										initialMode={active === "join" ? "join" : undefined}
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
