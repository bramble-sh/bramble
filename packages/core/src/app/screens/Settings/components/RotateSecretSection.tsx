import { Trans, useLingui } from "@lingui/react/macro";
import { Check, Copy, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { usePlatform } from "../../../../context/PlatformContext";
import { useCryptoErrorMessage } from "../../../../hooks/useCryptoErrorMessage";
import { useWeakPassword } from "../../../../hooks/usePasswordStrength";
import { useVault } from "../../../../hooks/useVault";
import { useVaultRegistry } from "../../../../hooks/useVaultRegistry";
import { type RosterPayload, removedKeys } from "../../../../sync/roster";
import { Button } from "../../../components/ui/button";
import { PasswordField } from "../../../components/ui/password-field";
import { PasswordStrengthMeter } from "../../../components/ui/password-strength-meter";
import { WeakPasswordNotice } from "../../../components/ui/weak-password-notice";
import { useCanRotateSecret } from "../../../hooks/useCanRotateSecret";
import { useErrorPastLock } from "../../../hooks/useErrorPastLock";
import { usePasswordFloor } from "../../../hooks/usePasswordFloor";
import { useSettingsHighlight } from "../settings-search";
import { Section } from "./primitives";

/**
 * Re-encrypt the vault under a fresh key.
 *
 * Shaped like Delete vault because it is in the same class: something a few people genuinely need
 * and nobody should reach by accident. So it is destructive-styled, it states every consequence
 * before asking for the password, and it suggests a backup first.
 *
 * All of the crypto lives in useVault.rotateSecret, which does it in one write and rolls back on
 * failure. This collects the password, suggests a new one when a device was removed from sync, and
 * shows the new recovery code once.
 */
export function RotateSecretSection() {
	const { rotateSecret } = useVault();
	const canRotate = useCanRotateSecret();
	// Browsers link to the desktop app rather than pairing with a code.
	const { clipboard, pairing, storage } = usePlatform();
	const { syncKey } = useVaultRegistry();
	const { t } = useLingui();
	const cryptoError = useCryptoErrorMessage();
	const showPastLock = useErrorPastLock();
	const [highlight, setHighlight] = useSettingsHighlight();
	const [asked] = useState(highlight === "rotate-secret");
	const [confirming, setConfirming] = useState(asked);
	const formRef = useRef<HTMLDivElement>(null);
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [freshCode, setFreshCode] = useState<string | null>(null);
	const [passwordChanged, setPasswordChanged] = useState(false);
	const [copied, setCopied] = useState(false);
	const [removedDevice, setRemovedDevice] = useState(false);
	const [newPassword, setNewPassword] = useState("");
	const [confirmPassword, setConfirmPassword] = useState("");
	const [newErrors, setNewErrors] = useState<{ password?: string; confirm?: string }>({});
	const [acceptedWeak, setAcceptedWeak] = useState(false);
	const weak = useWeakPassword(newPassword);
	const floor = usePasswordFloor();

	// Asked for once: left in the address, it would open the form again on every visit.
	useEffect(() => {
		if (highlight === "rotate-secret") void setHighlight(undefined);
	}, [highlight, setHighlight]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: again once the new password's fields are in
	useEffect(() => {
		if (asked) formRef.current?.scrollIntoView({ block: "start" });
	}, [asked, removedDevice]);

	// Read once as the form opens: rotating takes the group out of storage while the form still shows.
	useEffect(() => {
		if (!confirming) return;
		let live = true;
		void storage.getMeta<{ roster?: RosterPayload }>(syncKey("sync.group")).then((group) => {
			// By key: one whose key is still in the group is a device that came back, or its old row.
			if (live) setRemovedDevice(!!group?.roster && removedKeys(group.roster).length > 0);
		});
		return () => {
			live = false;
		};
	}, [confirming, storage, syncKey]);

	if (!canRotate) return null;

	const clearPasswords = () => {
		setPassword("");
		setNewPassword("");
		setConfirmPassword("");
		setNewErrors({});
		setAcceptedWeak(false);
	};

	const rotate = async (e: React.FormEvent) => {
		e.preventDefault();
		setError(null);
		const allowed = !newPassword || floor(newPassword);
		const errors = {
			password: allowed === true ? undefined : allowed,
			confirm: newPassword === confirmPassword ? undefined : t`Passwords don't match`,
		};
		setNewErrors(errors);
		if (errors.password || errors.confirm) return;
		setBusy(true);
		try {
			setFreshCode(await rotateSecret(password, newPassword || undefined));
			setPasswordChanged(newPassword !== "");
			clearPasswords();
			setConfirming(false);
		} catch (err) {
			if (!(await showPastLock(err))) setError(cryptoError(err));
		} finally {
			setBusy(false);
		}
	};

	// The new code is shown once and never again, so it stays on screen until dismissed rather
	// than clearing on the next render or a click elsewhere.
	if (freshCode) {
		return (
			<Section icon={<RefreshCw className="w-4 h-4 text-primary" />} title={t`Rotate secret`}>
				<div className="space-y-3">
					<p className="text-xs text-muted-foreground">
						<Trans>Save your new emergency code now. You won't be able to see it again.</Trans>
					</p>
					<p className="px-3 py-2 rounded-lg border border-border font-mono text-sm break-all">
						{freshCode}
					</p>
					<div className="flex items-center gap-2">
						<Button
							variant="secondary"
							size="sm"
							onClick={() => {
								void clipboard.copy(freshCode);
								setCopied(true);
							}}
						>
							{copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
							{copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
						</Button>
						<Button variant="ghost" size="sm" onClick={() => setFreshCode(null)}>
							<Trans>I've saved it</Trans>
						</Button>
					</div>
					<p className="text-xs text-muted-foreground">
						<Trans>
							This device has left sync. To bring another device back, add it here from Device sync,
							then choose Pair again on it.
						</Trans>
						{pairing && (
							<>
								{" "}
								<Trans>
									A browser linked to this app: in its Desktop app settings, choose Disconnect, then
									Link.
								</Trans>
							</>
						)}
					</p>
					{passwordChanged && (
						<p className="text-xs text-muted-foreground">
							<Trans>
								On your other devices, change the master password to your new one first.
							</Trans>
						</p>
					)}
				</div>
			</Section>
		);
	}

	return (
		<Section icon={<RefreshCw className="w-4 h-4 text-destructive" />} title={t`Rotate secret`}>
			{!confirming ? (
				<div className="space-y-3">
					<p className="text-xs text-muted-foreground">
						<Trans>
							Use this in case of a lost or stolen device. Rotating your key protects you from
							leaking your future vault data.
						</Trans>
					</p>
					<Button
						variant="destructiveOutline"
						size="sm"
						onClick={() => {
							setError(null);
							setConfirming(true);
						}}
					>
						<RefreshCw className="w-4 h-4" />
						<Trans>Rotate this vault's secret</Trans>
					</Button>
				</div>
			) : (
				<div ref={formRef} className="space-y-3 scroll-mt-8">
					{/* Every consequence, before the password field. Two of these lock people out of
					    things if they are not read: an emergency code they think still works, and
					    devices they assume will catch up on their own. */}
					<p className="text-xs text-muted-foreground">
						<Trans>This can't be undone:</Trans>
					</p>
					<ul className="text-xs text-muted-foreground space-y-1.5 list-disc ps-5">
						<li>
							<Trans>This device leaves sync. Pair your other devices again afterwards.</Trans>
						</li>
						<li>
							<Trans>Your emergency code stops working. You'll get a new one to save.</Trans>
						</li>
						<li>
							<Trans>Security keys and biometric unlock are turned off.</Trans>
						</li>
					</ul>
					<p className="text-xs text-muted-foreground">
						<Trans>Take a backup first.</Trans>
					</p>
					<form onSubmit={rotate} className="space-y-3">
						<PasswordField
							label={t`Master password`}
							autoFocus
							value={password}
							onChange={(e) => {
								setPassword(e.target.value);
								setError(null);
							}}
						/>
						{removedDevice && (
							<>
								<p className="text-xs text-muted-foreground">
									<Trans>
										You removed a device. If its owner knows your master password, choose a new one.
									</Trans>
								</p>
								<div>
									<PasswordField
										label={t`New master password (optional)`}
										error={newErrors.password}
										value={newPassword}
										onChange={(e) => {
											setNewPassword(e.target.value);
											setNewErrors({});
										}}
									/>
									<PasswordStrengthMeter value={newPassword} />
								</div>
								<PasswordField
									label={t`Confirm new password`}
									error={newErrors.confirm}
									value={confirmPassword}
									onChange={(e) => {
										setConfirmPassword(e.target.value);
										setNewErrors({});
									}}
								/>
								{weak && (
									<WeakPasswordNotice
										message={t`This password is weak. Anyone who gets your vault file could crack it offline.`}
										accepted={acceptedWeak}
										onAccept={setAcceptedWeak}
									/>
								)}
							</>
						)}
						{error && <p className="text-xs text-destructive">{error}</p>}
						<div className="flex justify-end gap-2">
							<Button
								variant="secondary"
								size="sm"
								onClick={() => {
									setConfirming(false);
									clearPasswords();
								}}
							>
								<Trans>Cancel</Trans>
							</Button>
							<Button
								variant="destructive"
								size="sm"
								type="submit"
								disabled={busy || !password || (weak && !acceptedWeak)}
							>
								{busy ? <Trans>Rotating…</Trans> : <Trans>Rotate secret</Trans>}
							</Button>
						</div>
					</form>
				</div>
			)}
		</Section>
	);
}
