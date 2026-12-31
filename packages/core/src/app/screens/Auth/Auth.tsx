import { Trans, useLingui } from "@lingui/react/macro";
import {
	Asterisk,
	ChevronDown,
	ExternalLink,
	KeyRound,
	LifeBuoy,
	Lock as LockIcon,
	Plus,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import type { BiometryType } from "../../../adapters/biometric";
import { useCan, usePlatform } from "../../../context/PlatformContext";
import { usePrefs } from "../../../hooks/usePrefs";
import { useSshAgentRequests } from "../../../hooks/useSshAgentRequests";
import { useVault } from "../../../hooks/useVault";
import { useVaultRegistry } from "../../../hooks/useVaultRegistry";
import { effectiveAllowPasscode } from "../../../vault/biometric-unlock";
import type { VaultColor } from "../../../vault/vault-colors";
import { displayLabel } from "../../../vault/vault-registry";
import { BiometryIcon } from "../../components/BiometryIcon";
import { BrambleGlyph } from "../../components/BrambleGlyph";
import { CommonPassword, DesktopActions, useDesktopSession } from "../../components/CommonPassword";
import { CryptoErrorText } from "../../components/CryptoErrorText";
import { DesktopVaults } from "../../components/DesktopVaults";
import { KeyStatusLine } from "../../components/KeyStatusLine";
import { SecondFactorFields, useSecondFactor } from "../../components/SecondFactorFields";
import { SshAgentRequestLine } from "../../components/SshAgentRequests";
import { Button } from "../../components/ui/button";
import { KeyHint, KeyHints } from "../../components/ui/kbd";
import { PasswordField } from "../../components/ui/password-field";
import { cn } from "../../components/ui/utils";
import { VaultColorPicker } from "../../components/VaultColorPicker";
import { pendingFirstColor, setPendingFirstColor } from "../../first-vault-color";
import { usePopOut } from "../../hooks/usePopOut";
import { securityKeyErrorText, useKeyPinMode, useKeyStatus } from "../../hooks/useSecurityKeyPin";
import { useVaultTransfer } from "../../hooks/useVaultTransfer";
import { useWebauthnHandoff, type WebauthnHandoff } from "../../hooks/useWebauthnHandoff";
import { useWebauthnUnlock } from "../../hooks/useWebauthnUnlock";
import { showTint } from "../../tint";
import {
	biometricFailure,
	fingerprintOutcome,
	platformKeyAutoOffered,
	shouldAutoPromptBiometric,
} from "./auto-biometric";
import { OlderVaultFile } from "./OlderVaultFile";

interface FormValues {
	masterPassword: string;
}

// iOS refuses the gate for a beat after the app returns to the foreground, so an unasked
// prompt gets a few tries before giving up (silently - the button is still there).
const AUTO_PROMPT_ATTEMPTS = 4;
const AUTO_PROMPT_RETRY_MS = 400;
// fprintd refuses a second claim while the lock screen or sudo holds the reader.
const FINGER_BUSY_RETRY_MS = 1000;

/** Vault unlock screen: master password (with a second factor, where the vault asks for one),
 * security key, and recovery-code paths. */

// Errors are kept raw and rendered by CryptoErrorText, which can link to the issue tracker.
const rawError = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function Auth() {
	const {
		hasVault,
		lockedByUser,
		unlock,
		showVault,
		hasPasswordSlot,
		secondFactors,
		hasWebauthnSlot,
		webauthnKeys,
		unlockWithWebauthnKey,
		hasRecoveryCode,
		unlockWithRecoveryCode,
		biometricEnabled,
		biometricAvailable,
		biometryType,
		biometryEnrolled,
		biometricSessionOnly,
		unlockWithBiometric,
		rearmBiometric,
		refreshBiometric,
		vaultError,
		olderVaultFile,
	} = useVault();
	const { shell, securityKeyPin, desktopLink, localUnlock } = usePlatform();
	// The desktop: "Tap to unlock" would read as its own Touch ID row, so a key is named a key.
	const canPlatformKeys = useCan("platformKeys");
	const { prefs } = usePrefs();
	// Clearing the selection returns to the picker (the auth guard redirects to /select).
	const { vaults, activeId, clearSelection } = useVaultRegistry();
	const multipleVaults = vaults.length > 1;
	// The vault this screen is unlocking, named in the top-left (mirrors the unlocked header).
	// Absent on first run, when there's no vault yet.
	const activeIndex = vaults.findIndex((v) => v.id === activeId);
	const vaultLabel = activeIndex >= 0 ? displayLabel(vaults[activeIndex]!, activeIndex) : null;
	const canWebauthnUnlock = useWebauthnUnlock();
	const { popOut, canPopOut } = usePopOut();
	const { t } = useLingui();
	const appName = shell.appName;
	const onPopOut = canPopOut ? popOut : undefined;

	// OS biometry can be turned off while backgrounded; re-probe on foreground so the button
	// reflects it. The same listener publishes visibility for the auto-prompt below.
	const [visible, setVisible] = useState(() => document.visibilityState === "visible");
	// The OS's own "the app is interactive", which the webview cannot see: on iOS the gate is
	// refused for over a second after this screen starts painting. Hosts with no app lifecycle
	// (extension, desktop) have no hook and are always active.
	const [foreground, setAppActive] = useState(() => shell.onAppStateChange === undefined);
	useEffect(() => shell.onAppStateChange?.(setAppActive), [shell]);
	useEffect(() => {
		const onVisible = () => {
			const nowVisible = document.visibilityState === "visible";
			setVisible(nowVisible);
			if (nowVisible) void refreshBiometric();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => document.removeEventListener("visibilitychange", onVisible);
	}, [refreshBiometric]);
	// A session-only gate holds a key only after an idle lock, so each lock asks again.
	useEffect(() => {
		if (biometricSessionOnly) void refreshBiometric();
	}, [biometricSessionOnly, refreshBiometric]);

	const [busy, setBusy] = useState(false);
	const factor = useSecondFactor(secondFactors);
	const [showRecovery, setShowRecovery] = useState(false);
	const [recoveryCode, setRecoveryCode] = useState("");
	const [recoveryError, setRecoveryError] = useState<string | null>(null);
	const {
		register,
		handleSubmit,
		formState: { errors, isDirty },
		setError,
		getValues,
		setValue,
		clearErrors,
		setFocus,
	} = useForm<FormValues>({ defaultValues: { masterPassword: "" } });

	// The cached VEK's OS gate is fixed when it is written, so bring it back in line with the
	// setting on the way in. One keychain write, never prompts, and it is what converts a device
	// armed by a build that predates the passcode-fallback setting (those always allowed it).
	// Fire-and-forget: this screen unmounts the moment the vault opens, and nothing here is
	// worth blocking or reporting on.
	// Which gate the setting asks for on THIS device: a phone with nothing enrolled in Face ID /
	// Touch ID can only ever use the passcode, whatever the preference says.
	const allowPasscode = effectiveAllowPasscode(biometryEnrolled, prefs.biometricPasscodeFallback);

	const sessionGate = biometricSessionOnly && prefs.biometricSessionGate;
	const rearm = useCallback(() => {
		void rearmBiometric(allowPasscode, sessionGate).catch(() => {});
	}, [rearmBiometric, allowPasscode, sessionGate]);

	const onSubmit = async ({ masterPassword }: FormValues) => {
		if (keyMode) return unlockWithPin(masterPassword);
		const taken = factor.take();
		if (taken === undefined) return;
		const given = unlockInWindow ? null : taken;
		setBusy(true);
		try {
			await unlock(masterPassword, undefined, given ?? undefined);
			rearm();
		} catch (e) {
			if (factor.takeError(e)) return;
			// Keep the typed value; the inline field error is the failure signal.
			// Do not resetField here: in RHF v7 it clears the error and makes failures silent.
			setError("masterPassword", { message: rawError(e) }, { shouldFocus: true });
		} finally {
			setBusy(false);
		}
	};

	// The colour picked for the first vault on the welcome screen, shown at once.
	const [firstColor, setFirstColor] = useState<VaultColor | undefined>(pendingFirstColor);
	const pickFirstColor = (color: VaultColor | undefined) => {
		setFirstColor(color);
		setPendingFirstColor(color);
		showTint(color);
	};

	const handleOpenSetup = async () => {
		setBusy(true);
		try {
			await shell.openSetup();
		} catch (e) {
			setError("masterPassword", { message: rawError(e) });
		} finally {
			setBusy(false);
		}
	};

	// `quiet` for the unasked-for attempt: dismissing a prompt nobody tapped for is not an error.
	const runWebauthnUnlock = useCallback(
		async (quiet = false) => {
			setBusy(true);
			try {
				await unlockWithWebauthnKey();
				rearm();
			} catch (e) {
				// Surface in the same field-error region as a wrong master password.
				if (!quiet) setError("masterPassword", { message: rawError(e) });
			} finally {
				setBusy(false);
			}
		},
		[unlockWithWebauthnKey, rearm, setError],
	);

	const couldNotRead = hasVault && vaultError !== null && !hasPasswordSlot && !hasWebauthnSlot;
	// Nothing unlocks a file this device didn't last save until the user chooses to open it.
	const olderFile = hasVault && olderVaultFile !== null;
	// The panel says why the vault didn't open, so the failed attempt's error goes with it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: olderFile is the change trigger
	useEffect(() => {
		clearErrors("masterPassword");
		setRecoveryError(null);
	}, [olderFile, clearErrors]);
	// A vault exists but its blob couldn't be read yet (commonly an FSA file whose
	// read permission needs a user gesture). Rather than a scary error + extra step,
	// show the unlock controls optimistically: the unlock click is itself a gesture,
	// so it grants file access, reads, and unlocks in one go. We can't know which
	// methods the vault has until it's read, so offer both password and security key.
	// The vault asks for more than its password, and nothing this app can ask for.
	const factorUnusable = hasVault && !olderFile && factor.blocked;
	const passwordWorks = hasPasswordSlot && !factorUnusable;
	const canTypePassword = hasVault && !olderFile && (passwordWorks || couldNotRead);
	// Hidden where it can't work (mobile): no PRF, so offering it would be a dead end even for
	// a vault synced from a browser with a registered key. Declared up here because it doubles as
	// the handoff's readiness gate: a resume before this is true would unlock against no active
	// vault. See useWebauthnHandoff.
	const webauthnKeyAvailable =
		hasVault && !olderFile && canWebauthnUnlock && (hasWebauthnSlot || couldNotRead);

	const autoPromptedKeyRef = useRef(false);
	// Resume an unlock the popup could not host (Firefox); no-op everywhere else.
	const onResume = useCallback(
		(intent: WebauthnHandoff) => {
			if (intent.webauthn !== "unlock") return;
			// "Unlock on open" would start a second request, which aborts this one (#443).
			autoPromptedKeyRef.current = true;
			void runWebauthnUnlock();
		},
		[runWebauthnUnlock],
	);
	const { mustHandOff, handOff, openWindow } = useWebauthnHandoff(onResume, webauthnKeyAvailable);
	// The attached popup closes under a file picker, and in some browsers under a key's prompt.
	const unlockInWindow =
		canTypePassword &&
		factor.shown &&
		(mustHandOff || (canPopOut && factor.kind === "key-file" && !factor.choice));
	// Whoever needs no second factor can go on right here.
	const showPasswordForm = canTypePassword && (!unlockInWindow || factor.optional);

	// The desktop on macOS and Linux takes the key's PIN in the same field as the master password:
	// "Unlock with security key" turns one into the other, and a plugged-in key turns it on its own.
	// See docs/security-keys-desktop-firefox.md, section 6.
	const inlineKey = Boolean(securityKeyPin) && webauthnKeyAvailable && showPasswordForm;
	const { keyMode, setKeyMode, keyPresent } = useKeyPinMode(securityKeyPin, {
		enabled: inlineKey,
		passwordEmpty: () => !getValues("masterPassword"),
	});
	const keyStatus = useKeyStatus(securityKeyPin);
	const switchToKey = (on: boolean) => {
		setKeyMode(on);
		setValue("masterPassword", "");
		clearErrors("masterPassword");
		setTimeout(() => setFocus("masterPassword"), 0);
	};

	// Set when the user gives up on a key still waiting for its touch: the request then fails, and
	// that is their choice rather than something to report.
	const gaveUp = useRef(false);
	const giveUpOnKey = useCallback(() => {
		gaveUp.current = true;
		void securityKeyPin?.cancel();
	}, [securityKeyPin]);

	const unlockWithPin = async (pin: string) => {
		gaveUp.current = false;
		setBusy(true);
		try {
			await unlockWithWebauthnKey({ pin });
			rearm();
		} catch (e) {
			// A wrong PIN leaves the field empty for the next go, with the tries left under it.
			if (!gaveUp.current) {
				setValue("masterPassword", "");
				setError(
					"masterPassword",
					{ message: securityKeyErrorText(e, "unlock") },
					{ shouldFocus: true },
				);
			}
		} finally {
			setBusy(false);
		}
	};

	// Escape while the key waits for its touch gives up on it, like a dialog's Cancel would.
	useEffect(() => {
		if (!keyMode || !busy || !securityKeyPin) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") giveUpOnKey();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [keyMode, busy, securityKeyPin, giveUpOnKey]);

	const handleWebauthnKey = () => {
		if (mustHandOff) {
			handOff({ webauthn: "unlock" });
			return;
		}
		void runWebauthnUnlock();
	};

	// Memoized, unlike its siblings: the auto-prompt effect below depends on it.
	// "retry" means the gate never opened and is worth asking again; see the effect.
	const handleBiometric = useCallback(
		async (auto = false): Promise<"done" | "retry"> => {
			setBusy(true);
			try {
				await unlockWithBiometric(allowPasscode);
				rearm();
			} catch (e) {
				const failure = biometricFailure(e, auto);
				// Stay busy so the retry does not flicker the label.
				if (failure === "retry") return "retry";
				const message =
					failure === "invalidated"
						? t`Your face or fingerprint settings changed. Use your master password.`
						: failure === "lockout"
							? t`Too many failed attempts. Unlock your device with its passcode first, or use your master password.`
							: failure === "message"
								? rawError(e)
								: null;
				if (message) setError("masterPassword", { message });
			}
			setBusy(false);
			return "done";
		},
		[unlockWithBiometric, allowPasscode, rearm, setError, t],
	);

	const handleRecovery = async (e: React.SyntheticEvent) => {
		e.preventDefault();
		setRecoveryError(null);
		setBusy(true);
		try {
			await unlockWithRecoveryCode(recoveryCode);
			rearm();
		} catch (err) {
			setRecoveryError(rawError(err));
		} finally {
			setBusy(false);
		}
	};

	const firstRun = !hasVault;
	const recoveryAvailable = hasVault && !olderFile && hasRecoveryCode;
	// Device-local biometric is the fast path when set up; the password/security-key/
	// recovery methods stay as the fallback below it.
	const showBiometric = hasVault && !olderFile && biometricEnabled && biometricAvailable;
	const onlyRecovery =
		recoveryAvailable && factorUnusable && !webauthnKeyAvailable && !showBiometric;
	const recoveryOpen = recoveryAvailable && (showRecovery || onlyRecovery);
	// Opt-in fast unlock: present the gate as soon as this screen is up, one attempt per mount
	// (= per lock episode, since the guard bounces here on every lock). docs/auth-and-unlock.md.
	const autoPromptedRef = useRef(false);
	// The terminal request this screen is showing, by the same test as its line. Running ssh asks
	// for the unlock, so each request gets one prompt of its own, even after the Lock button.
	const { current: sshRequest } = useSshAgentRequests();
	const requestId =
		sshRequest && (!sshRequest.vaultId || sshRequest.vaultId === activeId) ? sshRequest.id : null;
	const { pending } = useVaultTransfer();
	const session = useDesktopSession(hasVault);
	const [browserOnly, setBrowserOnly] = useState(false);
	// A user already entering a password or completing a specific request keeps that screen.
	const offerDesktop =
		!browserOnly && !busy && !isDirty && !olderFile && !showRecovery && !requestId && !pending;
	const delegated = offerDesktop && session.state === "open";
	const appActive = foreground && !(offerDesktop && (delegated || session.state === "checking"));
	const showDifferentVault = !firstRun && multipleVaults && !delegated;
	const promptedForRef = useRef<string | null>(null);
	const keyPromptedForRef = useRef<string | null>(null);
	// The retry sequence outlives the effect that starts it: this effect re-runs on nearly every
	// render (handleBiometric is rebuilt whenever Lingui's `t` is), and hanging the loop off its
	// cleanup silently cancelled the retries after the first attempt.
	const mountedRef = useRef(true);
	useEffect(
		() => () => {
			mountedRef.current = false;
		},
		[],
	);
	useEffect(() => {
		const fire = shouldAutoPromptBiometric({
			// A session-only gate listens on its own, below.
			enabled: prefs.biometricAutoPrompt && !biometricSessionOnly,
			offered: showBiometric,
			lockedByUser,
			requested: requestId !== null,
			visible,
			appActive,
			attempted: requestId ? promptedForRef.current === requestId : autoPromptedRef.current,
		});
		if (!fire) return;
		// A hidden document is not rendered, so its rAF never runs: this holds the prompt until
		// the app is genuinely painting, even in a webview that never reports hidden. The flag is
		// set where it fires, so a re-render that cancels the frame reschedules.
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => {
				autoPromptedRef.current = true;
				promptedForRef.current = requestId;
				void (async () => {
					// Painting is not the same as being able to present system UI: on iOS the gate
					// is refused for a moment after a resume. Ask again rather than dropping the
					// user on the password form they opted out of.
					for (let i = 0; i < AUTO_PROMPT_ATTEMPTS && mountedRef.current; i++) {
						if ((await handleBiometric(true)) === "done") return;
						await new Promise((r) => setTimeout(r, AUTO_PROMPT_RETRY_MS));
					}
					if (mountedRef.current) setBusy(false); // gave up, silently: the button remains
				})();
			});
		});
		return () => cancelAnimationFrame(frame);
	}, [
		prefs.biometricAutoPrompt,
		biometricSessionOnly,
		showBiometric,
		lockedByUser,
		requestId,
		visible,
		appActive,
		handleBiometric,
	]);
	// A session-only gate (fprintd) shows no system prompt, so the screen listens for a finger
	// beside the password field for as long as the window has focus, as a login screen does.
	const [listening, setListening] = useState(false);
	const [fingerNote, setFingerNote] = useState<"noMatch" | "lockout" | null>(null);
	const [scanRound, setScanRound] = useState(0);
	const listenRef = useRef({ unlockWithBiometric, rearm });
	listenRef.current = { unlockWithBiometric, rearm };
	// One scan at a time: a second Claim while one runs is refused by fprintd.
	const scanningRef = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: scanRound restarts a scan that wound down, activeId one for another vault
	useEffect(() => {
		if (!biometricSessionOnly || !showBiometric || !visible || !appActive) return;
		if (scanningRef.current) return;
		let live = true;
		scanningRef.current = true;
		setListening(true);
		void (async () => {
			try {
				while (live && mountedRef.current) {
					const { unlockWithBiometric: scan, rearm: armAgain } = listenRef.current;
					try {
						await scan(false);
						armAgain();
						return;
					} catch (e) {
						const next = fingerprintOutcome(e);
						if (next === "again") {
							setFingerNote("noMatch");
							continue;
						}
						if (next === "busy") {
							await new Promise((r) => setTimeout(r, FINGER_BUSY_RETRY_MS));
							continue;
						}
						if (next === "lockout") setFingerNote("lockout");
						return;
					}
				}
			} finally {
				scanningRef.current = false;
				if (mountedRef.current) {
					setListening(false);
					// Focus left and came back while this scan wound down: listen again.
					if (!live) setScanRound((n) => n + 1);
				}
			}
		})();
		return () => {
			live = false;
		};
	}, [biometricSessionOnly, showBiometric, visible, appActive, scanRound, activeId]);
	// The same opt-in, under the same rules, for the browser's Touch ID / Windows Hello passkey (#180).
	const keyAutoOffered = platformKeyAutoOffered({
		keyAvailable: webauthnKeyAvailable,
		keyKinds: webauthnKeys.map((k) => k.kind),
		mustHandOff,
		deviceGateOffered: showBiometric,
	});
	useEffect(() => {
		const fire = shouldAutoPromptBiometric({
			enabled: prefs.biometricAutoPrompt,
			offered: keyAutoOffered,
			lockedByUser,
			requested: requestId !== null,
			visible,
			appActive,
			attempted: requestId ? keyPromptedForRef.current === requestId : autoPromptedKeyRef.current,
		});
		if (!fire) return;
		// After a paint, as above: a passkey prompt from a document that isn't up yet is refused.
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => {
				autoPromptedKeyRef.current = true;
				keyPromptedForRef.current = requestId;
				void runWebauthnUnlock(true);
			});
		});
		return () => cancelAnimationFrame(frame);
	}, [
		prefs.biometricAutoPrompt,
		keyAutoOffered,
		lockedByUser,
		requestId,
		visible,
		appActive,
		runWebauthnUnlock,
	]);
	// The label tracks the enrolled modality, like the icon.
	const biometricLabel = (
		{
			faceId: t`Unlock with Face ID`,
			opticId: t`Unlock with Optic ID`,
			touchId: t`Unlock with Touch ID`,
			appleWatch: t`Unlock with Apple Watch`,
			touchIdOrWatch: t`Unlock with Touch ID or Apple Watch`,
			windowsHello: t`Unlock with Windows Hello`,
			fingerprint: t`Unlock with fingerprint`,
			passcode: t`Unlock with passcode`,
			biometric: t`Unlock with biometrics`,
		} satisfies Record<BiometryType, string>
	)[biometryType];

	// The vault's name is the title; with several vaults it is also the way to another one.
	const titleText = firstRun
		? t`Welcome to ${appName}`
		: delegated
			? t`Autofill`
			: (vaultLabel ?? appName);
	const unlockName = keyMode
		? t`Unlock with security key`
		: webauthnKeyAvailable || showBiometric
			? t`Unlock with master password`
			: t`Unlock Vault`;
	// fprintd has no button: a status line while it listens, or after it gave up.
	const fingerLine = showBiometric && biometricSessionOnly && (listening || fingerNote !== null);
	const biometricButton = showBiometric && !biometricSessionOnly;
	const alternatives = !firstRun && (biometricButton || fingerLine || webauthnKeyAvailable);

	if (delegated && session.grant)
		return (
			<div className="h-screen">
				<DesktopVaults
					key={session.grant}
					session={session}
					onPopOut={onPopOut}
					onLocal={() => setBrowserOnly(true)}
				/>
			</div>
		);

	return (
		<div className="relative h-screen flex flex-col bg-background">
			{onPopOut && (
				<Button
					variant="ghost"
					size="none"
					onClick={onPopOut}
					className="absolute top-2.5 inset-e-2.5 z-10 p-[7px] text-muted-foreground hover:text-foreground"
					aria-label={t`Open in window`}
					title={t`Open in window`}
				>
					<ExternalLink className="w-4 h-4" />
				</Button>
			)}
			<div className="flex-1 min-h-0 overflow-y-auto">
				<div className="min-h-full flex items-center px-7 py-8 short:py-5">
					{/* Sideways on a phone: the vault on the left, the way in on the right. */}
					<div className="w-full max-w-[18.75rem] mx-auto short:grid short:max-w-[38rem] short:grid-cols-2 short:items-center short:gap-10">
						<div className="mb-6 text-center short:mb-0">
							<div className="flex justify-center mb-3">
								{showDifferentVault ? (
									// Same action as the name below; a mouse shortcut, so kept out of the tab order.
									<button
										type="button"
										onClick={() => clearSelection()}
										disabled={busy}
										tabIndex={-1}
										aria-hidden="true"
										title={t`Choose a different vault`}
										className="rounded-full"
									>
										<BrambleGlyph className="size-[60px] text-tint-ink" />
									</button>
								) : (
									<BrambleGlyph
										className={`${firstRun ? "size-[88px]" : "size-[60px]"} text-tint-ink`}
									/>
								)}
							</div>
							{showDifferentVault ? (
								<h1 className="font-heading text-[1.7rem] leading-tight">
									<button
										type="button"
										onClick={() => clearSelection()}
										disabled={busy}
										aria-label={t`${titleText}, choose a different vault`}
										title={t`Choose a different vault`}
										className="inline-flex max-w-full items-center gap-1 rounded-full bg-muted/60 py-0.5 ps-3.5 pe-2.5 transition-colors hover:bg-muted"
									>
										<span data-testid="active-vault-label" className="truncate">
											{titleText}
										</span>
										<ChevronDown className="w-5 h-5 shrink-0 text-muted-foreground" />
									</button>
								</h1>
							) : (
								<h1 className="font-heading text-[1.7rem] leading-tight">
									<span data-testid={firstRun ? undefined : "active-vault-label"}>{titleText}</span>
								</h1>
							)}
							{firstRun ? (
								<p className="mt-2 text-sm text-muted-foreground">
									<Trans>Set up a vault to start saving your passwords, cards, and notes.</Trans>
								</p>
							) : (
								<p className="mt-0.5 text-sm text-muted-foreground">
									{delegated ? <Trans>Unlocked on this computer</Trans> : <Trans>Locked</Trans>}
								</p>
							)}
							<SshAgentRequestLine unlocking={busy} />
							<TransferLine />
						</div>

						<div>
							{olderFile && <OlderVaultFile />}
							{firstRun && (
								<>
									{/* The first thing to do is make it yours: the ring and the screen take the colour
									    at once, and the vault is created in it (first-vault-color.ts). */}
									<div className="mb-6 flex flex-col items-center gap-3">
										<p className="text-xs text-muted-foreground">{t`Pick a color for your first vault`}</p>
										<VaultColorPicker
											value={firstColor}
											onChange={pickFirstColor}
											withDefault
											className="justify-center"
										/>
									</div>
									<Button
										variant="primary"
										size="lg"
										fullWidth
										onClick={() => void handleOpenSetup()}
										disabled={busy}
										className="text-sm"
									>
										<Plus className="w-4 h-4" />
										{busy ? t`Opening…` : t`Add a vault`}
									</Button>
								</>
							)}

							{!firstRun && desktopLink?.pickLogin && <DesktopActions session={session} />}
							{delegated && (
								<Button variant="text" fullWidth onClick={() => setBrowserOnly(true)}>
									<Trans>Unlock browser vault separately</Trans>
								</Button>
							)}
							{!firstRun && localUnlock && (
								<div className="mb-3">
									<CommonPassword onOpen={showVault} />
								</div>
							)}
							{!firstRun && !delegated && showPasswordForm && (
								<form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
									<div className="space-y-1.5">
										<PasswordField
											label={keyMode ? t`Security key PIN` : t`Master password`}
											autoFocus
											startAdornment={
												keyMode ? (
													<KeyRound className="w-4 h-4" />
												) : (
													<LockIcon className="w-4 h-4" />
												)
											}
											{...(keyMode ? { autoComplete: "off" } : {})}
											error={
												errors.masterPassword?.message ? (
													<CryptoErrorText message={errors.masterPassword.message} />
												) : undefined
											}
											{...register("masterPassword", {
												required: !keyMode
													? t`Please enter your master password`
													: securityKeyPin?.pinOptional
														? false
														: t`Enter your security key's PIN.`,
											})}
										/>
										{/* While the key works: what it needs. Before: plug it in, if it isn't. */}
										{keyMode && (
											<KeyStatusLine state={busy ? keyStatus : keyPresent ? null : "insert"} />
										)}
									</div>
									{unlockInWindow && factor.error && (
										<p role="alert" className="text-xs text-destructive">
											{factor.error}
										</p>
									)}
									{!keyMode && !unlockInWindow && (
										<SecondFactorFields
											input={factor}
											busy={busy}
											pickInWindow={canPopOut ? openWindow : undefined}
										/>
									)}
									<Button
										type="submit"
										variant="primary"
										size="none"
										fullWidth
										disabled={busy}
										// "Unlock" on the button; the full name says which way in it is.
										aria-label={busy ? undefined : unlockName}
										className="py-2 text-sm font-semibold"
									>
										{busy ? (keyMode ? t`Waiting for your key…` : t`Unlocking…`) : t`Unlock`}
									</Button>
								</form>
							)}

							{!delegated && unlockInWindow && (
								<Button
									variant={showPasswordForm ? "secondary" : "primary"}
									size="none"
									fullWidth
									onClick={openWindow}
									className={cn("py-2 text-sm font-semibold", showPasswordForm && "mt-2.5")}
								>
									<ExternalLink className="w-4 h-4" />
									<Trans>Unlock in a window</Trans>
								</Button>
							)}

							{!delegated && factorUnusable && (
								<p className="text-center text-sm text-muted-foreground">
									{hasPasswordSlot ? (
										<Trans>This vault's second factor doesn't work in this app.</Trans>
									) : (
										<Trans>This vault needs a newer version of Bramble.</Trans>
									)}
								</p>
							)}

							{!delegated && alternatives && (
								<div className="mt-4 space-y-2.5">
									{showPasswordForm && (
										<div
											aria-hidden
											className="flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border"
										>
											<Trans>or</Trans>
										</div>
									)}
									{fingerLine && (
										<div
											role="status"
											className="flex flex-col items-center gap-1 py-2 text-sm text-muted-foreground"
										>
											{listening && (
												<span className="flex items-center gap-2">
													<BiometryIcon type={biometryType} className="w-4 h-4" />
													{t`Touch the fingerprint reader`}
												</span>
											)}
											{fingerNote && (
												<span className="text-xs">
													{fingerNote === "noMatch"
														? t`Fingerprint not recognised. Try again.`
														: t`Too many tries. Use your master password.`}
												</span>
											)}
										</div>
									)}
									{biometricButton && (
										<Button
											variant={showPasswordForm ? "secondary" : "primary"}
											size="none"
											fullWidth
											onClick={() => void handleBiometric()}
											disabled={busy}
											className="py-2 text-sm"
										>
											<BiometryIcon type={biometryType} className="w-4 h-4" />
											{busy ? t`Verifying…` : biometricLabel}
										</Button>
									)}
									{webauthnKeyAvailable && (
										<Button
											variant={showPasswordForm || showBiometric ? "secondary" : "primary"}
											size="none"
											fullWidth
											// Where the PIN is typed in Bramble, this only turns the field around, and
											// stays usable while the key waits: it is the way out for someone without it.
											onClick={
												inlineKey
													? () => {
															if (busy && keyMode) giveUpOnKey();
															switchToKey(!keyMode);
														}
													: handleWebauthnKey
											}
											disabled={busy && !(inlineKey && keyMode)}
											className="py-2 text-sm"
										>
											{inlineKey && keyMode ? (
												<Asterisk className="w-4 h-4" />
											) : (
												<KeyRound className="w-4 h-4" />
											)}
											{inlineKey
												? keyMode
													? t`Use master password`
													: t`Unlock with security key`
												: busy
													? t`Waiting for your key…`
													: canPlatformKeys
														? t`Tap to unlock`
														: t`Unlock with security key`}
										</Button>
									)}
								</div>
							)}

							{!delegated && couldNotRead && (
								<p className="mt-3 text-center text-xs text-muted-foreground">
									<Trans>Your browser may ask for access to your vault file when you unlock.</Trans>
								</p>
							)}

							{!delegated && recoveryOpen && (
								<form onSubmit={handleRecovery} className="mt-5 space-y-3">
									<p className="text-xs text-muted-foreground">
										<Trans>Enter your emergency code. Older copies call it a recovery code.</Trans>
									</p>
									<PasswordField
										label={t`Emergency code`}
										startAdornment={<LifeBuoy className="w-4 h-4" />}
										autoFocus
										value={recoveryCode}
										onChange={(e) => setRecoveryCode(e.target.value)}
										disabled={busy}
										className="font-mono"
										error={recoveryError ? <CryptoErrorText message={recoveryError} /> : undefined}
									/>
									<Button
										type="submit"
										variant="primary"
										size="none"
										fullWidth
										disabled={busy || !recoveryCode.trim()}
										className="py-2.5 text-base font-semibold"
									>
										{busy ? t`Unlocking…` : t`Unlock`}
									</Button>
									{!onlyRecovery && (
										<div className="flex justify-center">
											<Button
												variant="text"
												size="none"
												onClick={() => {
													setShowRecovery(false);
													setRecoveryCode("");
													setRecoveryError(null);
												}}
												disabled={busy}
												className="px-2 py-1 text-sm"
											>
												<Trans>Cancel</Trans>
											</Button>
										</div>
									)}
								</form>
							)}

							{!firstRun && !delegated && !recoveryOpen && (
								<div className="mt-5 flex flex-col items-center gap-1">
									{recoveryAvailable && (
										<Button
											variant="text"
											size="none"
											onClick={() => {
												setRecoveryError(null);
												setShowRecovery(true);
											}}
											className="py-1 text-sm"
										>
											<Trans>Unlock with emergency code</Trans>
										</Button>
									)}
									{/* One vault: adding another starts here. With several, the vault picker does it. */}
									{!couldNotRead && !multipleVaults && (
										<Button
											variant="text"
											size="none"
											onClick={() => void handleOpenSetup()}
											disabled={busy}
											className="py-1 text-sm"
										>
											<Trans>Add a vault</Trans>
										</Button>
									)}
								</div>
							)}
						</div>
					</div>
				</div>
			</div>
			{!firstRun && (
				// Wraps rather than scroll sideways: at large text the key hint takes a line of its own.
				<footer className="shrink-0 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
					<span className="inline-flex items-center gap-1.5">
						<LockIcon className="w-3 h-3" />
						<Trans>Encrypted on your device</Trans>
					</span>
					{!delegated && showPasswordForm && (
						<KeyHints className="ms-auto">
							<KeyHint keys={["↵"]}>
								<Trans>Unlock</Trans>
							</KeyHint>
						</KeyHints>
					)}
				</footer>
			)}
		</div>
	);
}

/** While a move or copy waits on this vault: what unlocking it finishes, and a way back. */
function TransferLine() {
	const { pending, cancel } = useVaultTransfer();
	const { activeId } = useVaultRegistry();
	if (!pending || pending.into !== activeId) return null;
	return (
		<p className="mt-2 text-sm text-muted-foreground">
			{pending.keep ? (
				<Trans>Unlock to finish copying.</Trans>
			) : (
				<Trans>Unlock to finish moving.</Trans>
			)}{" "}
			<Button variant="link" size="none" onClick={cancel} className="text-sm">
				<Trans>Cancel</Trans>
			</Button>
		</p>
	);
}
