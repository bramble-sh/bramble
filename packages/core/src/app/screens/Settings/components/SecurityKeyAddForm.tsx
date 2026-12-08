import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, useRef, useState } from "react";
import { SecurityKeyError } from "../../../../adapters/security-key";
import { usePlatform } from "../../../../context/PlatformContext";
import { useVault } from "../../../../hooks/useVault";
import { KeyStatusLine } from "../../../components/KeyStatusLine";
import { Button } from "../../../components/ui/button";
import { PasswordField } from "../../../components/ui/password-field";
import { TextField } from "../../../components/ui/text-field";
import { securityKeyErrorText, useKeyStatus } from "../../../hooks/useSecurityKeyPin";

/** CTAP2's floor; a key may ask for more, and then says so by refusing. */
const MIN_PIN_LENGTH = 4;

/**
 * Adding a security key in the desktop and mobile apps: a name, the key's PIN typed right here,
 * and a touch (or, on a phone, the key held to it). A key with no PIN yet is given one first.
 * Where Windows or iOS asks for the PIN in its own dialog, there is no PIN field. See
 * docs/security-keys-desktop-firefox.md, section 6, and docs/security-keys-mobile.md.
 */
export function SecurityKeyAddForm({
	onDone,
	onCancel,
}: {
	onDone: () => void;
	onCancel: () => void;
}) {
	const { registerWebauthnKey } = useVault();
	const { securityKeyPin: keyPin, target } = usePlatform();
	const status = useKeyStatus(keyPin);
	const { t } = useLingui();
	const [label, setLabel] = useState("");
	const [pin, setPin] = useState("");
	const [newPin, setNewPin] = useState("");
	const [confirm, setConfirm] = useState("");
	/** The key has no PIN yet, so the form asks for a new one. */
	const [choosing, setChoosing] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	/** Said above the PIN field, as opposed to an error. */
	const [notice, setNotice] = useState<string | null>(null);
	/** Cancel pressed while the key waited: the request ends, and its failure is nobody's news. */
	const cancelled = useRef(false);

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy) return;
		let opts: { pin?: string; newPin?: string } = {};
		if (keyPin && choosing) {
			if (newPin.length < MIN_PIN_LENGTH) return setError(i18n._(msg`Use at least 4 characters.`));
			if (newPin !== confirm) return setError(i18n._(msg`The PINs don't match.`));
			opts = { newPin };
		} else if (keyPin) {
			if (!pin) return setError(i18n._(msg`Enter your security key's PIN.`));
			opts = { pin };
		}
		setError(null);
		setNotice(null);
		setBusy(true);
		try {
			await registerWebauthnKey(label.trim() || i18n._(msg`Security key`), "securityKey", opts);
			onDone();
		} catch (err) {
			if (cancelled.current) return;
			const trouble = err instanceof SecurityKeyError ? err.trouble : null;
			if (trouble === "not-set") {
				setChoosing(true);
			} else if (choosing && trouble === "required") {
				// The new PIN took, but adding the key did not: the key has a PIN now, so ask for it.
				setChoosing(false);
				setNotice(i18n._(msg`This key has a PIN now. Enter it to add the key.`));
			} else {
				setError(securityKeyErrorText(err, "add"));
			}
			setPin("");
		} finally {
			if (!cancelled.current) setBusy(false);
		}
	};

	const cancel = () => {
		if (busy) {
			cancelled.current = true;
			void keyPin?.cancel();
		}
		onCancel();
	};

	return (
		<form className="ml-12 mt-3 space-y-3" onSubmit={submit}>
			<TextField
				label={t`Key name (optional)`}
				autoFocus
				value={label}
				onChange={(e) => setLabel(e.target.value)}
				disabled={busy}
			/>
			{!keyPin && (
				// Windows and iOS can't read the secret while they add the key, so they ask again for
				// the read.
				<p className="text-xs text-muted-foreground">
					{target === "ios" ? (
						<Trans>Your iPhone asks for your key's PIN and a tap, twice.</Trans>
					) : (
						<Trans>Windows asks for your key's PIN and a touch, twice.</Trans>
					)}
				</p>
			)}
			{notice && <p className="text-xs">{notice}</p>}
			{keyPin && !choosing && (
				<div className="space-y-1.5">
					<PasswordField
						label={t`Security key PIN`}
						autoComplete="off"
						value={pin}
						onChange={(e) => setPin(e.target.value)}
						disabled={busy}
					/>
					<p className="text-xs text-muted-foreground">
						<Trans>Only used to add the key. Bramble never stores it.</Trans>
					</p>
				</div>
			)}
			{keyPin && choosing && (
				<div className="space-y-3">
					<p className="text-xs">
						<Trans>This key has no PIN yet. Choose one.</Trans>
					</p>
					<PasswordField
						label={t`New PIN`}
						autoComplete="new-password"
						value={newPin}
						onChange={(e) => setNewPin(e.target.value)}
						disabled={busy}
					/>
					<div className="space-y-1.5">
						<PasswordField
							label={t`Confirm PIN`}
							autoComplete="new-password"
							value={confirm}
							onChange={(e) => setConfirm(e.target.value)}
							disabled={busy}
						/>
						<p className="text-xs text-muted-foreground">
							<Trans>Your key keeps this PIN. Bramble never stores it.</Trans>
						</p>
					</div>
				</div>
			)}
			{busy && <KeyStatusLine state={status} />}
			{error && <p className="text-xs text-destructive">{error}</p>}
			<div className="flex flex-wrap gap-2">
				<Button type="submit" variant="primary" size="sm" disabled={busy}>
					{busy ? t`Adding…` : t`Add key`}
				</Button>
				{/* Never disabled: someone without their key must not wait out the timeout. */}
				<Button type="button" variant="secondary" size="sm" onClick={cancel}>
					<Trans>Cancel</Trans>
				</Button>
			</div>
		</form>
	);
}
