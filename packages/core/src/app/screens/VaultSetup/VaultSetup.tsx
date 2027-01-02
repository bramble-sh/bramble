import { Plural, Trans } from "@lingui/react/macro";
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { usePlatform } from "../../../context/PlatformContext";
import { useCryptoErrorMessage } from "../../../hooks/useCryptoErrorMessage";
import type { JoinUnlock } from "../../../hooks/useVault";
import type { VaultColor } from "../../../vault/vault-colors";
import { setAppBackHandler } from "../../android-back";
import { BrambleGlyph } from "../../components/BrambleGlyph";
import { SasDisplay } from "../../components/SasDisplay";
import { KeyHint, KeyHints } from "../../components/ui/kbd";
import type { NewVaultImport } from "../Import/ImportShell";
import { DesktopLinkBanner } from "./components/DesktopLinkBanner";
import { DesktopLinkCard } from "./components/DesktopLinkCard";
import { JoinCard } from "./components/JoinCard";
import { PasswordCard } from "./components/PasswordCard";
import { RestoreOrImport } from "./components/RestoreOrImport";
import { SetupChoices } from "./components/SetupChoices";
import { SetupHeader } from "./components/SetupHeader";
import type { VaultSetupFormValues, VaultSetupMode } from "./types";
import { useCentered } from "./useCentered";

export type { VaultSetupMode } from "./types";

interface VaultSetupProps {
	mode: VaultSetupMode;
	onModeChange: (mode: VaultSetupMode) => void;
	onCreate: (password: string, label: string, color: VaultColor | undefined) => Promise<void>;
	/** Create a new vault by pairing to another device with its invite code (both first-run and
	 * adding). Resolves when the join completes; the parent drives the terminal screen. Absent
	 * where this host can't join, and the choice then goes. */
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
	/** The "Restore or import" choice. `onRestore` is a .bramble
	 * backup restored: called on success so the parent drives the terminal screen, `addedNew`
	 * marking a restored-into-new locked vault vs the first vault unlocked in place. `into` is
	 * another app's export, imported into a vault created for it. No choice without both. */
	onRestore?: (result: { addedNew: boolean }) => void;
	into?: NewVaultImport;
	/** That import is creating its vault and writing to it: nothing may leave the screen now. */
	importing?: boolean;
	/** The desktop app's vault has arrived over the link; the parent drives the terminal screen. */
	onDesktopLinked?: () => void;
	/** Compact presentation for the single-window mobile host. */
	mobile?: boolean;
	/** Adding a parallel vault (vaults already exist): its form asks for a name and a colour too. The
	 * screens are otherwise the first vault's. See docs/multiple-vaults.md. */
	adding?: boolean;
	/** How many vaults there are, when adding one: the footer counts them. */
	vaultCount?: number;
	/** The colour a vault being added starts in: one no other vault has. */
	newColor?: VaultColor;
	/** Dismiss the setup shell and return to the main app: Cancel, top left, or Escape, on the
	 * first screen. Single-window hosts only: the extension's is a tab to close. */
	onBack?: () => void;
}

/** Add a vault: choose to create / join / restore, then set the master password (or paste a pairing
 * code / restore a .bramble backup). The vault lives in the platform's own storage, no file-location step. */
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
	// `?setup=desktop` can name the link card where there is no desktop app to link.
	const effectiveMode: VaultSetupMode = mode === "desktop" && !desktopLink ? "choose" : mode;
	const choosing = effectiveMode === "choose";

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
		form.reset({ masterPassword: "", confirmPassword: "", label: "", color: undefined });
		onModeChange(next);
	};
	const back = () => handleModeChange("choose");
	const leave = choosing ? onBack : back;
	const leaveRef = useRef(leave);
	leaveRef.current = leave;

	// Escape does what Cancel or Back does, unless it is closing a dialog on this screen. Not on the
	// link card, whose own Back also lets the link go.
	const canLeave = !!leave && effectiveMode !== "desktop" && !busy && !joining && !importing;
	useEffect(() => {
		if (!canLeave) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented) return;
			if (document.querySelector('[aria-modal="true"]')) return;
			leaveRef.current?.();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [canLeave]);
	// Android's back too: from a form to the choices, and from there out of setup, as its host does.
	const canGoBack = canLeave && !choosing;
	useEffect(() => {
		if (!canGoBack) return;
		setAppBackHandler(() => {
			leaveRef.current?.();
			return true;
		});
		return () => setAppBackHandler(null);
	}, [canGoBack]);

	// In a tab or a window. A phone keeps Cancel and Back at the top, and so do the long lists.
	const centered = useCentered(
		!mobile && !joining && (choosing || effectiveMode === "create" || effectiveMode === "join"),
		`${effectiveMode} ${!!adding}`,
	);

	// While the join runs (a new empty vault is briefly active), show a dedicated connecting state
	// instead of the setup form. Not for the desktop link:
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
	const header = (
		<SetupHeader
			mode={effectiveMode}
			mobile={mobile}
			adding={adding}
			onCancel={onBack}
			// The link card has its own, which also lets the link go.
			onBack={effectiveMode === "desktop" ? undefined : back}
			disabled={busy || importing}
		/>
	);
	return (
		<div className="min-h-screen bg-background flex flex-col">
			<div className="mx-auto w-full max-w-xl flex-1 pt-4 pb-6">
				<div ref={centered}>
					{effectiveMode === "desktop" ? (
						<DesktopLinkCard
							from={adding ? "add" : "setup"}
							header={header}
							onBack={back}
							onLinked={onDesktopLinked}
						/>
					) : (
						<>
							{header}
							{choosing ? (
								<>
									{desktopLink && (
										<div className="px-5">
											<DesktopLinkBanner onLink={() => handleModeChange("desktop")} />
										</div>
									)}
									<SetupChoices
										onChoose={handleModeChange}
										showJoin={!!onJoin}
										showRestore={!!(onRestore && into)}
									/>
								</>
							) : (
								<div className="px-5 pt-2">
									{effectiveMode === "restore" && onRestore && into ? (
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
							)}
						</>
					)}
				</div>
			</div>
			{adding && (
				<footer className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
					<KeyHints>
						{creating && (
							<KeyHint keys={["↵"]}>
								<Trans>Create</Trans>
							</KeyHint>
						)}
						{canLeave && (
							<KeyHint keys={["Esc"]}>
								{choosing ? <Trans>Cancel</Trans> : <Trans>Back</Trans>}
							</KeyHint>
						)}
					</KeyHints>
					{vaultCount !== undefined && (
						<span className="ms-auto">
							<Plural value={count} one="# vault on this device" other="# vaults on this device" />
						</span>
					)}
				</footer>
			)}
		</div>
	);
}
