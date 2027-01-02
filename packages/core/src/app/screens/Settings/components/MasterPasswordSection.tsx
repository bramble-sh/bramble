import { Trans, useLingui } from "@lingui/react/macro";
import { AlertTriangle, Asterisk } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { useCan } from "../../../../context/PlatformContext";
import { useCryptoErrorMessage } from "../../../../hooks/useCryptoErrorMessage";
import { useWeakPassword } from "../../../../hooks/usePasswordStrength";
import { useVault } from "../../../../hooks/useVault";
import { askedAfterCodeUnlock } from "../../../code-unlock-mark";
import { ReauthField } from "../../../components/ReauthField";
import { Button } from "../../../components/ui/button";
import { Modal } from "../../../components/ui/modal";
import { PasswordField } from "../../../components/ui/password-field";
import { PasswordStrengthMeter } from "../../../components/ui/password-strength-meter";
import { Toggle } from "../../../components/ui/toggle";
import { cn } from "../../../components/ui/utils";
import { WeakPasswordNotice } from "../../../components/ui/weak-password-notice";
import { useInSyncGroup } from "../../../hooks/useInSyncGroup";
import { usePasswordFloor } from "../../../hooks/usePasswordFloor";
import { useReauth } from "../../../hooks/useReauth";
import { useSettingsHighlight } from "../settings-search";
import { Row } from "./primitives";

interface PwFormValues {
	currentPassword: string;
	newPassword: string;
	confirmPassword: string;
}

/** Settings section for setting, changing, or disabling the vault's master password. */
export function MasterPasswordSection() {
	const {
		hasPasswordSlot,
		hasRecoveryCode,
		unlockedWithRecoveryCode,
		webauthnKeys,
		verifyMasterPassword,
		verifyRecoveryCode,
		changeMasterPassword,
		setMasterPassword,
		disableMasterPassword,
	} = useVault();
	const { t } = useLingui();
	const cryptoError = useCryptoErrorMessage();
	// Setting a password on a vault without one is a new way in: a tap of one of its keys first, or
	// its emergency code where the keys are gone. Turning one off asks for it.
	const reauth = useReauth();
	const hasWebauthnKey = webauthnKeys.length > 0;
	// A key Bramble Desktop holds needs Bramble unlocked first, so it can't replace the password, and
	// a key from another device that never unlocked here may not work here (docs/security-key-sync.md).
	const onlyHeldByBramble = hasWebauthnKey && webauthnKeys.every((k) => k.heldByBramble);
	const hasTriedKey = webauthnKeys.some((k) => !k.heldByBramble && !k.untried);
	// Pairing needs the password, and a synced vault can pair again at any time.
	const inSyncGroup = useInSyncGroup();
	// Where keys can never be the only way in (desktop, phones), a switch that is always on is
	// noise. It still shows on a vault with no password yet, so one can be set.
	const keyOnlyUnlock = useCan("keyOnlyUnlock");
	const offersSwitch = keyOnlyUnlock || !hasPasswordSlot;
	const explainsOff = keyOnlyUnlock && hasPasswordSlot;
	const canTurnOff = keyOnlyUnlock && hasTriedKey && !inSyncGroup;
	// "change" reveals current+new+confirm; "set" reveals new+confirm (re-enable
	// or first-time on a key-only vault); null = form closed.
	const [formMode, setFormMode] = useState<null | "change" | "set">(null);
	const [pwSuccess, setPwSuccess] = useState<null | "changed" | "set">(null);
	/** A recovery-code change in a synced vault: the other devices still use the old password. */
	const [othersOld, setOthersOld] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [confirmingDisable, setConfirmingDisable] = useState(false);
	const [disableError, setDisableError] = useState<string | null>(null);
	const [disabling, setDisabling] = useState(false);
	const [acceptedWeak, setAcceptedWeak] = useState(false);
	// The change form proves the current recovery code instead of the password: the default
	// after a recovery-code unlock, since the password is probably forgotten.
	const [withRecoveryCode, setWithRecoveryCode] = useState(false);
	const formErrorRef = useRef<HTMLDivElement>(null);
	const [highlight, setHighlight] = useSettingsHighlight();
	const highlighted = highlight === "master-password";
	const highlightRef = useRef<HTMLDivElement>(null);

	const {
		register,
		handleSubmit,
		reset,
		resetField,
		setError,
		watch,
		formState: { errors, isSubmitting },
	} = useForm<PwFormValues>({
		defaultValues: { currentPassword: "", newPassword: "", confirmPassword: "" },
	});
	const newPasswordValue = watch("newPassword");
	const weak = useWeakPassword(newPasswordValue ?? "");
	const floor = usePasswordFloor();
	const blockedByWeak = weak && !acceptedWeak;

	useEffect(() => {
		if (formError) {
			formErrorRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
		}
	}, [formError]);

	useEffect(() => {
		if (!highlighted) return;
		highlightRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
		askedAfterCodeUnlock();
	}, [highlighted]);

	const closeForm = () => {
		reauth.reset();
		setFormMode(null);
		setFormError(null);
		setAcceptedWeak(false);
		reset();
	};

	const onSubmit = async ({ currentPassword, newPassword }: PwFormValues) => {
		setFormError(null);
		setPwSuccess(null);
		try {
			if (formMode === "change") {
				const ok = withRecoveryCode
					? await verifyRecoveryCode(currentPassword)
					: await verifyMasterPassword(currentPassword);
				if (!ok) {
					setError(
						"currentPassword",
						{
							message: withRecoveryCode
								? t`Emergency code is incorrect`
								: t`Current password is incorrect`,
						},
						{ shouldFocus: true },
					);
					return;
				}
				const { othersOnOldPassword } = await changeMasterPassword(
					newPassword,
					withRecoveryCode ? undefined : currentPassword,
				);
				setOthersOld(othersOnOldPassword);
				setPwSuccess("changed");
			} else {
				await setMasterPassword(newPassword, reauth.auth());
				reauth.reset();
				setPwSuccess("set");
			}
			reset();
			setFormMode(null);
			// Suggest rotating a recovery code that was just used, but leave it to the user.
			if (withRecoveryCode || unlockedWithRecoveryCode) setHighlight("recovery-code");
			else if (highlighted) setHighlight(undefined);
		} catch (e) {
			if (reauth.takeError(e)) return;
			setFormError(cryptoError(e));
		}
	};

	// The toggle mirrors whether a master password exists. Turning it on for a
	// key-only vault opens the set form; turning it off (when a key exists to
	// fall back on) opens the disable confirmation.
	const onToggle = (next: boolean) => {
		setPwSuccess(null);
		if (next && !hasPasswordSlot) {
			setFormError(null);
			reset();
			setWithRecoveryCode(false);
			setFormMode("set");
		} else if (!next && hasPasswordSlot && canTurnOff) {
			setDisableError(null);
			setConfirmingDisable(true);
		}
	};

	const closeDisable = () => {
		setConfirmingDisable(false);
		reauth.reset();
	};

	const confirmDisable = async () => {
		setDisableError(null);
		setDisabling(true);
		try {
			await disableMasterPassword(reauth.auth());
			closeDisable();
		} catch (e) {
			if (!reauth.takeError(e)) setDisableError(cryptoError(e));
		} finally {
			setDisabling(false);
		}
	};

	return (
		<div ref={highlightRef} className={cn("space-y-4", highlighted && "rounded-xl bg-muted p-3")}>
			{highlighted && (
				<p className="text-xs text-primary">
					{hasPasswordSlot ? (
						<Trans>
							You unlocked with your emergency code. If you've forgotten your master password,
							change it here.
						</Trans>
					) : (
						<Trans>
							You unlocked with your emergency code. You can set a master password here.
						</Trans>
					)}
				</p>
			)}
			<Row
				icon={<Asterisk className="w-4 h-4 text-primary" />}
				title={t`Master password`}
				subtitle={
					hasPasswordSlot ? t`Required to unlock your vault.` : t`Off. You unlock by tapping a key.`
				}
			>
				{offersSwitch && (
					<Toggle
						checked={hasPasswordSlot}
						onChange={onToggle}
						disabled={hasPasswordSlot && !canTurnOff}
						label={t`Require master password to unlock`}
					/>
				)}
			</Row>

			{hasPasswordSlot && formMode !== "change" && (
				<div className="flex items-center justify-between gap-3">
					<p className="text-sm font-medium">
						<Trans>Change your master password</Trans>
					</p>
					<Button
						variant="secondary"
						onClick={() => {
							reset();
							setFormError(null);
							setPwSuccess(null);
							setWithRecoveryCode(unlockedWithRecoveryCode && hasRecoveryCode);
							setFormMode("change");
						}}
						size="sm"
						className="shrink-0"
					>
						<Trans>Change</Trans>
					</Button>
				</div>
			)}

			{explainsOff && !hasWebauthnKey && (
				<p className="-mt-2 text-xs text-muted-foreground">
					<Trans>
						Add a key under Additional unlock methods before you can turn off the master password.
					</Trans>
				</p>
			)}
			{explainsOff && hasWebauthnKey && !onlyHeldByBramble && !hasTriedKey && !inSyncGroup && (
				<p className="-mt-2 text-xs text-muted-foreground">
					<Trans>
						Unlock with one of your keys on this device once before you can turn off the master
						password.
					</Trans>
				</p>
			)}
			{explainsOff && onlyHeldByBramble && (
				<p className="-mt-2 text-xs text-muted-foreground">
					<Trans>
						Add a key outside Bramble Desktop before you can turn off the master password.
					</Trans>
				</p>
			)}
			{explainsOff && hasWebauthnKey && !onlyHeldByBramble && inSyncGroup && (
				<p className="-mt-2 text-xs text-muted-foreground">
					<Trans>Pairing devices needs a master password</Trans>
				</p>
			)}

			{pwSuccess && !formMode && (
				<p className="text-xs text-primary">
					{pwSuccess === "changed" ? t`Master password updated.` : t`Master password set.`}
				</p>
			)}
			{pwSuccess === "changed" && othersOld && !formMode && (
				<p className="text-xs text-muted-foreground">
					{t`Your other devices still use the old master password. Change it there too.`}
				</p>
			)}

			{formMode && (
				<form className="space-y-3 pt-1" onSubmit={handleSubmit(onSubmit)} noValidate>
					{formError && (
						<div
							ref={formErrorRef}
							role="alert"
							aria-live="assertive"
							className="flex items-start gap-2 rounded-md border border-destructive/50 bg-destructive/15 px-3 py-2.5 text-sm text-destructive"
						>
							<AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
							<span className="font-medium">{formError}</span>
						</div>
					)}
					{formMode === "set" && <ReauthField reauth={reauth} disabled={isSubmitting} />}
					{formMode === "change" && (
						<div>
							<PasswordField
								label={withRecoveryCode ? t`Current emergency code` : t`Current password`}
								autoFocus
								error={errors.currentPassword?.message}
								{...register("currentPassword", {
									required: withRecoveryCode
										? t`Enter your emergency code`
										: t`Enter your current password`,
								})}
							/>
							{hasRecoveryCode && (
								<Button
									variant="link"
									size="none"
									onClick={() => {
										resetField("currentPassword");
										setWithRecoveryCode((v) => !v);
									}}
									className="mt-1.5 text-xs"
								>
									{withRecoveryCode ? (
										<Trans>Use your master password instead</Trans>
									) : (
										<Trans>Use your emergency code instead</Trans>
									)}
								</Button>
							)}
						</div>
					)}
					<div>
						<PasswordField
							label={t`New password`}
							autoFocus={formMode === "set"}
							error={errors.newPassword?.message}
							{...register("newPassword", {
								required: t`Enter a new password`,
								// Only the hard floor (too short) blocks; weakness warns below.
								validate: floor,
							})}
						/>
						<PasswordStrengthMeter value={newPasswordValue ?? ""} />
					</div>
					<PasswordField
						label={t`Confirm new password`}
						error={errors.confirmPassword?.message}
						{...register("confirmPassword", {
							required: t`Confirm your new password`,
							validate: (value) => value === newPasswordValue || t`Passwords don't match`,
						})}
					/>
					{weak && (
						<WeakPasswordNotice
							message={t`This password is weak. Anyone who gets your vault file could crack it offline.`}
							accepted={acceptedWeak}
							onAccept={setAcceptedWeak}
						/>
					)}
					<div className="flex items-center justify-end gap-2">
						<Button
							variant="secondary"
							size="sm"
							onClick={closeForm}
							disabled={isSubmitting}
							className="hover:bg-background/50"
						>
							<Trans>Cancel</Trans>
						</Button>
						<Button
							type="submit"
							variant="primary"
							size="sm"
							disabled={isSubmitting || blockedByWeak || (formMode === "set" && !reauth.ready)}
						>
							{isSubmitting
								? t`Saving…`
								: formMode === "change"
									? t`Update password`
									: t`Set password`}
						</Button>
					</div>
				</form>
			)}

			<Modal open={confirmingDisable} onClose={closeDisable}>
				<form
					className="p-6 space-y-4"
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						void confirmDisable();
					}}
				>
					<div className="flex items-start gap-3">
						<div className="icon-sized inline-flex items-center justify-center w-10 h-10 rounded-lg bg-destructive/15 shrink-0">
							<AlertTriangle className="w-5 h-5 text-destructive" />
						</div>
						<div>
							<h2 className="text-base">
								<Trans>Disable master password?</Trans>
							</h2>
							<p className="text-sm text-muted-foreground mt-1">
								<Trans>
									You'll unlock this vault with a key only. If you lose all your keys, your
									emergency code is the only way back in.
								</Trans>
							</p>
						</div>
					</div>
					<ReauthField reauth={reauth} autoFocus disabled={disabling} />
					{disableError && <p className="text-xs text-destructive">{disableError}</p>}
					<div className="flex items-center justify-end gap-2">
						<Button
							variant="secondary"
							size="sm"
							onClick={closeDisable}
							disabled={disabling}
							className="hover:bg-background/50"
						>
							<Trans>Cancel</Trans>
						</Button>
						<Button
							type="submit"
							variant="destructive"
							size="sm"
							disabled={disabling || !reauth.ready}
						>
							{disabling ? t`Disabling…` : t`Disable master password`}
						</Button>
					</div>
				</form>
			</Modal>
		</div>
	);
}
