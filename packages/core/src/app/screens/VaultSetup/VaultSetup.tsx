import { Plural, Trans } from "@lingui/react/macro";
import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { usePlatform } from "../../../context/PlatformContext";
import { useCryptoErrorMessage } from "../../../hooks/useCryptoErrorMessage";
import type { JoinUnlock } from "../../../hooks/useVault";
import type { VaultColor } from "../../../vault/vault-colors";
import { BrambleGlyph } from "../../components/BrambleGlyph";
import { SasDisplay } from "../../components/SasDisplay";
import { Kbd } from "../../components/ui/kbd";
import type { NewVaultImport } from "../Import/ImportShell";
import { DesktopLinkBanner } from "./components/DesktopLinkBanner";
import { DesktopLinkCard } from "./components/DesktopLinkCard";
import { JoinCard } from "./components/JoinCard";
import { ModeTabs } from "./components/ModeTabs";
import { PasswordCard } from "./components/PasswordCard";
import { RestoreOrImport } from "./components/RestoreOrImport";
import { SetupHeader } from "./components/SetupHeader";
import type { VaultSetupFormValues, VaultSetupMode } from "./types";

export type { VaultSetupMode } from "./types";

interface VaultSetupProps {
	mode: VaultSetupMode;
	onModeChange: (mode: VaultSetupMode) => void;
	onCreate: (password: string, label: string, color: VaultColor | undefined) => Promise<void>;
	/** Create a new vault by pairing to another device with its invite code (both first-run and
	 * adding). Resolves when the join completes; the parent drives the terminal screen. Absent
	 * (no join tab) where per-vault sync isn't supported (mobile, for now). */
	onJoin?: (pairingCode: string, unlock: JoinUnlock) => Promise<void>;
	/** A setup-flow join is running (new vault created, pairing into it): show the connecting state. */
	joining?: boolean;
	/** The last join failure, surfaced in the join form. */
	joinError?: string | null;
	/** The pairing SAS, once the channel is authenticated: the user compares it against the same
	 * value on the inviting device before approving there. Absent until then. */
	joinSas?: string | null;
	/** The same SAS as emoji indices, which is the form the user compares. Absent from a host that
	 * predates the emoji SAS, leaving the digits as the only comparison. */
	joinSasEmoji?: number[] | null;
	/** The "Restore or import" tab, rendered inline like the others. `onRestore` is a .bramble
	 * backup restored: called on success so the parent drives the terminal screen, `addedNew`
	 * marking a restored-into-new locked vault vs the first vault unlocked in place. `into` is
	 * another app's export, imported into a vault created for it. No tab without both. */
	onRestore?: (result: { addedNew: boolean }) => void;
	into?: NewVaultImport;
	/** That import is creating its vault and writing to it: nothing may leave the screen now. */
	importing?: boolean;
	/** The desktop app's vault has arrived over the link; the parent drives the terminal screen. */
	onDesktopLinked?: () => void;
	/** Compact presentation for the single-window mobile host. */
	mobile?: boolean;
	/** Adding a parallel vault (vaults already exist): shows a name field and the "Add a vault"
	 * heading. Create/restore/join are offered the same way as first-run. See docs/multiple-vaults.md. */
	adding?: boolean;
	/** How many vaults there are, when adding one: the footer counts them. */
	vaultCount?: number;
	/** The colour a vault being added starts in: one no other vault has. */
	newColor?: VaultColor;
	/** Dismiss the setup shell and return to the main app: Cancel, top left, or Escape. Absent
	 * on first run (0 vaults) - there's nowhere to go back to yet. Single-window hosts only. */
	onBack?: () => void;
}

/** Vault setup: pick create / restore / join, then set the master password (or restore a .bramble
 * backup / paste a pairing code). The vault lives in the platform's own storage, no file-location step. */
export function VaultSetup({
	mode,
	onModeChange,
	onCreate,
	onJoin,
	joining,
	joinError,
	joinSas,
	joinSasEmoji,
	onRestore,
	into,
	importing,
	onDesktopLinked,
	mobile,
	adding,
	vaultCount,
	newColor,
	onBack,
}: VaultSetupProps) {
	const [busy, setBusy] = useState(false);
	const [submitError, setSubmitError] = useState<string | null>(null);
	const cryptoError = useCryptoErrorMessage();
	const form = useForm<VaultSetupFormValues>({
		defaultValues: { masterPassword: "", confirmPassword: "", label: "" },
	});
	const { desktopLink } = usePlatform();
	// Fall a tab back to create when its panel isn't available (no join / no restore / no link here).
	const effectiveMode: VaultSetupMode =
		(mode === "join" && !onJoin) ||
		(mode === "restore" && !(onRestore && into)) ||
		(mode === "desktop" && !desktopLink)
			? "create"
			: mode;

	const handleCreate = async ({ masterPassword, label, color }: VaultSetupFormValues) => {
		setSubmitError(null);
		setBusy(true);
		try {
			// The vault list can arrive after the form, so the starting colour is read at the end.
			await onCreate(masterPassword, label, adding ? (color ?? newColor) : undefined);
		} catch (e) {
			setSubmitError(cryptoError(e));
		} finally {
			setBusy(false);
		}
	};

	const handleModeChange = (next: VaultSetupMode) => {
		if (next === mode || importing) return;
		setSubmitError(null);
		form.reset({ masterPassword: "", confirmPassword: "", label: "" });
		onModeChange(next);
	};

	// Escape cancels, as Cancel does, unless it is closing a dialog on this screen.
	useEffect(() => {
		if (!onBack || busy || joining || importing) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented) return;
			if (document.querySelector('[aria-modal="true"]')) return;
			onBack();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onBack, busy, joining, importing]);

	// While the join runs (a new empty vault is briefly active, which would otherwise flip the
	// tabs), show a dedicated connecting state instead of the setup form. Not for the desktop link:
	// its card runs the join and hands over when the vault opens, so it shows its own progress.
	// Unmounting it mid-flow lost the hand-over, and the tab sat on the first step.
	if (joining && effectiveMode !== "desktop") {
		return (
			<div className="min-h-screen bg-background flex items-center justify-center p-6">
				<div className="w-full max-w-xl text-center">
					<BrambleGlyph className="w-16 h-16 text-tint-ink mb-4 inline-block" />
					<h1 className="text-2xl mb-2">
						{joinSas ? (
							<Trans>Check this matches</Trans>
						) : (
							<Trans>Connecting to your other device…</Trans>
						)}
					</h1>
					{joinSas ? (
						<>
							{/* The comparison is the whole defence, so it is the loudest thing on screen and
							    the instruction is one sentence. */}
							<p className={`text-muted-foreground ${mobile ? "text-base" : "text-sm"}`}>
								<Trans>
									Your other device is showing the same symbols. Confirm it there only if they match
									these.
								</Trans>
							</p>
							<div className="mt-6">
								<SasDisplay digits={joinSas} emoji={joinSasEmoji ?? undefined} large />
							</div>
							<p className="mt-4 text-xs text-muted-foreground">
								<Trans>
									If they differ, someone else is trying to join. Reject it there and start again
									with a new code.
								</Trans>
							</p>
							{/* Backgrounding here isn't survivable: the OS suspends the app and the connection
							    dies with it. Cheaper to warn than to explain the failure afterwards. */}
							<p className="mt-2 text-xs text-muted-foreground">
								<Trans>Keep this screen open until pairing finishes.</Trans>
							</p>
						</>
					) : (
						<p className={`text-muted-foreground ${mobile ? "text-base" : "text-sm"}`}>
							<Trans>Keep the invite open on your other device while the vault transfers.</Trans>
						</p>
					)}
					<Loader2 className="w-6 h-6 mt-6 inline-block animate-spin text-primary" />
				</div>
			</div>
		);
	}

	const creating = effectiveMode === "create";
	const count = vaultCount ?? 0;
	return (
		<div className="min-h-screen bg-background flex flex-col">
			<div className="mx-auto w-full max-w-xl pt-4 pb-6">
				<SetupHeader mode={effectiveMode} mobile={mobile} adding={adding} onCancel={onBack} />
				{effectiveMode !== "desktop" && desktopLink && (
					<div className="px-5">
						<DesktopLinkBanner onLink={() => handleModeChange("desktop")} />
					</div>
				)}
				{effectiveMode !== "desktop" && (
					<ModeTabs
						mode={effectiveMode}
						onChange={handleModeChange}
						disabled={busy || importing}
						showRestore={!!(onRestore && into)}
						showJoin={!!onJoin}
					/>
				)}
				<div className="px-5 pt-4">
					{effectiveMode === "desktop" ? (
						<DesktopLinkCard
							from={adding ? "add" : "setup"}
							onBack={() => handleModeChange("create")}
							onLinked={onDesktopLinked}
						/>
					) : effectiveMode === "restore" && onRestore && into ? (
						<RestoreOrImport onRestored={onRestore} into={into} />
					) : effectiveMode === "join" && onJoin ? (
						<JoinCard onJoin={onJoin} busy={!!joining} error={joinError ?? null} />
					) : (
						<PasswordCard
							form={form}
							busy={busy}
							submitError={submitError}
							onSubmit={handleCreate}
							showName={adding}
							defaultColor={newColor}
						/>
					)}
				</div>
			</div>
			{adding && (
				<footer className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
					{/* Where there is a keyboard: Return creates, Escape cancels. */}
					<span aria-hidden className="inline-flex items-center gap-3 pointer-coarse:hidden">
						{creating && (
							<span className="inline-flex items-center gap-1.5">
								<Kbd>↵</Kbd>
								<Trans>Create</Trans>
							</span>
						)}
						{onBack && (
							<span className="inline-flex items-center gap-1.5">
								<Kbd>Esc</Kbd>
								<Trans>Cancel</Trans>
							</span>
						)}
					</span>
					{vaultCount !== undefined && (
						<span className="ml-auto">
							<Plural value={count} one="# vault on this device" other="# vaults on this device" />
						</span>
					)}
				</footer>
			)}
		</div>
	);
}
