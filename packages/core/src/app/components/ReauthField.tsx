import { Trans, useLingui } from "@lingui/react/macro";
import { LifeBuoy, LockIcon } from "lucide-react";
import type { Reauth } from "../hooks/useReauth";
import { Button } from "./ui/button";
import { PasswordField } from "./ui/password-field";

/**
 * Asks again who is at the device, inside the form of the action it guards: the master password,
 * or on a vault without one, a tap of one of its keys (said here, done on submit) or its
 * emergency code. Where a tap would close the window, it sends the user on to one that won't.
 */
export function ReauthField({
	reauth,
	disabled,
	autoFocus,
}: {
	reauth: Reauth;
	disabled?: boolean;
	autoFocus?: boolean;
}) {
	const { t } = useLingui();

	if (reauth.mode === "password") {
		return (
			<PasswordField
				label={t`Master password`}
				startAdornment={<LockIcon className="w-4 h-4" />}
				autoFocus={autoFocus}
				value={reauth.value}
				onChange={(e) => reauth.setValue(e.target.value)}
				error={reauth.error ?? undefined}
				disabled={disabled}
			/>
		);
	}

	if (reauth.mode === "code") {
		return (
			<div className="space-y-1.5">
				<PasswordField
					label={t`Emergency code`}
					startAdornment={<LifeBuoy className="w-4 h-4" />}
					autoFocus={autoFocus}
					value={reauth.value}
					onChange={(e) => reauth.setValue(e.target.value)}
					error={reauth.error ?? undefined}
					disabled={disabled}
				/>
				<Button
					variant="link"
					size="none"
					className="text-xs"
					onClick={() => reauth.setUseCode(false)}
					disabled={disabled}
				>
					<Trans>Use a key instead</Trans>
				</Button>
			</div>
		);
	}

	return (
		<div className="space-y-1.5">
			<p className="text-xs text-muted-foreground">
				{reauth.needsWindow ? (
					<Trans>Confirming with your key continues in a window.</Trans>
				) : (
					<Trans>You'll confirm it's you with one of your keys first.</Trans>
				)}
			</p>
			{reauth.error && <p className="text-xs text-destructive">{reauth.error}</p>}
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				{reauth.needsWindow && (
					<Button
						variant="secondary"
						size="sm"
						onClick={reauth.continueInWindow}
						disabled={disabled}
					>
						<Trans>Continue in a window</Trans>
					</Button>
				)}
				{reauth.canUseCode && (
					<Button
						variant="link"
						size="none"
						className="text-xs"
						onClick={() => reauth.setUseCode(true)}
						disabled={disabled}
					>
						<Trans>Use your emergency code instead</Trans>
					</Button>
				)}
			</div>
		</div>
	);
}
