import { Trans, useLingui } from "@lingui/react/macro";
import { LockIcon, Tag } from "lucide-react";
import { useState } from "react";
import { type UseFormReturn, useController } from "react-hook-form";
import { useWeakPassword } from "../../../../hooks/usePasswordStrength";
import type { VaultColor } from "../../../../vault/vault-colors";
import { Button } from "../../../components/ui/button";
import { PasswordField } from "../../../components/ui/password-field";
import { PasswordStrengthMeter } from "../../../components/ui/password-strength-meter";
import { TextField } from "../../../components/ui/text-field";
import { WeakPasswordNotice } from "../../../components/ui/weak-password-notice";
import { VaultColorPicker } from "../../../components/VaultColorPicker";
import { usePasswordFloor } from "../../../hooks/usePasswordFloor";
import type { VaultSetupFormValues } from "../types";

interface PasswordCardProps {
	form: UseFormReturn<VaultSetupFormValues>;
	busy: boolean;
	submitError: string | null;
	onSubmit: (values: VaultSetupFormValues) => Promise<void>;
	/** Show the vault's name and colour (when adding a parallel vault). */
	showName?: boolean;
	/** The colour shown as picked until another is. */
	defaultColor?: VaultColor;
	/** Nothing to create yet (an import with every vault left out). */
	disabled?: boolean;
}

/** The master-password form for creating a vault; gates weak passwords behind an explicit opt-in.
 * Opening an existing vault is the separate "Restore or import" flow, not this form. */
export function PasswordCard({
	form,
	busy,
	submitError,
	onSubmit,
	showName,
	defaultColor,
	disabled,
}: PasswordCardProps) {
	const { t } = useLingui();
	const {
		register,
		handleSubmit,
		watch,
		control,
		formState: { errors },
	} = form;
	const pw = watch("masterPassword");
	const color = useController({ control, name: "color" });
	// Weak (but allowed) passwords warn + require an explicit opt-in before creation.
	const weak = useWeakPassword(pw ?? "");
	const floor = usePasswordFloor();
	const [acceptedWeak, setAcceptedWeak] = useState(false);
	const blockedByWeak = weak && !acceptedWeak;
	const lock = <LockIcon className="w-4 h-4" />;

	return (
		<form onSubmit={handleSubmit(onSubmit)} className="space-y-3">
			{showName && (
				<>
					<TextField
						label={t`Vault name, such as Work`}
						type="text"
						autoComplete="off"
						startAdornment={<Tag className="w-4 h-4" />}
						{...register("label")}
					/>
					<div className="space-y-2 pb-1">
						<p className="text-xs text-muted-foreground">{t`Color`}</p>
						<VaultColorPicker
							value={color.field.value ?? defaultColor}
							onChange={(c) => c && color.field.onChange(c)}
						/>
					</div>
				</>
			)}
			<div>
				<PasswordField
					label={t`Master password`}
					startAdornment={lock}
					error={errors.masterPassword?.message}
					{...register("masterPassword", {
						required: t`Choose a master password`,
						// Only the hard floor (too short) blocks creation; weakness is a warning below.
						validate: floor,
					})}
				/>
				<PasswordStrengthMeter value={pw ?? ""} />
			</div>
			<PasswordField
				label={t`Confirm master password`}
				startAdornment={lock}
				error={errors.confirmPassword?.message}
				{...register("confirmPassword", {
					required: t`Re-enter the password`,
					validate: (v) => v === pw || t`passwords don't match`,
				})}
			/>
			{weak && (
				<WeakPasswordNotice
					message={t`This password is weak. Anyone who gets your vault file could crack it offline.`}
					accepted={acceptedWeak}
					onAccept={setAcceptedWeak}
				/>
			)}
			<p className="text-xs text-muted-foreground">
				<Trans>
					Remember this password, then save the emergency code on the next screen. They're the only
					ways into your vault.
				</Trans>
			</p>
			{submitError && (
				<p role="alert" className="text-sm text-destructive">
					{submitError}
				</p>
			)}
			<Button
				type="submit"
				variant="primary"
				size="none"
				fullWidth
				disabled={busy || blockedByWeak || disabled}
				className="mt-1 py-2.5 text-base font-semibold"
			>
				{busy ? <Trans>Creating…</Trans> : <Trans>Create vault</Trans>}
			</Button>
		</form>
	);
}
