import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { KeyRound, LockIcon, Tag } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { SecurityKeyError } from "../../../../adapters/security-key";
import { usePlatform } from "../../../../context/PlatformContext";
import { useVault } from "../../../../hooks/useVault";
import { ReauthFailedError } from "../../../../vault/reauth";
import { KeyStatusLine } from "../../../components/KeyStatusLine";
import { Button } from "../../../components/ui/button";
import { ModalHeader } from "../../../components/ui/modal";
import { PasswordField } from "../../../components/ui/password-field";
import { TextField } from "../../../components/ui/text-field";
import { cn } from "../../../components/ui/utils";
import { securityKeyErrorText, useKeyStatus } from "../../../hooks/useSecurityKeyPin";

/** CTAP2's floor; a key may ask for more, and then says so by refusing. */
const MIN_PIN_LENGTH = 4;

/**
 * Adding a security key in the desktop and mobile apps, as the body of a dialog: a name, the key's
 * PIN typed right here, and the touches (or, on a phone, the key held to it), shown as their own
 * step. A key with no PIN yet is given one first. Where Windows or iOS asks for the PIN in its own
 * dialog, there is no PIN field. See docs/security-keys-desktop-firefox.md, section 6, and
 * docs/security-keys-mobile.md. A new key is a new way in, so the master password is asked for too
 * (a vault without one taps a key it already has first).
 */
export function SecurityKeyAddForm({
	onDone,
	onCancel,
}: {
	onDone: () => void;
	onCancel: () => void;
}) {
	const { registerWebauthnKey, hasPasswordSlot } = useVault();
	const { securityKeyPin: keyPin, target } = usePlatform();
	const status = useKeyStatus(keyPin);
	const { t } = useLingui();
	const [label, setLabel] = useState("");
	const [master, setMaster] = useState("");
	const [masterError, setMasterError] = useState<string | null>(null);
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
		if (busy || (hasPasswordSlot && !master)) return;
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
		setMasterError(null);
		setNotice(null);
		setBusy(true);
		try {
			await registerWebauthnKey(
				label.trim() || i18n._(msg`Security key`),
				"securityKey",
				hasPasswordSlot ? { password: master } : { webauthnKey: true },
				opts,
			);
			onDone();
		} catch (err) {
			if (cancelled.current) return;
			if (err instanceof ReauthFailedError && hasPasswordSlot) {
				setMasterError(err.message);
				return;
			}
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

	// While the key works: the ring and what to do, in place of the fields (the mockup's touch step).
	const touching = busy && status !== null && status !== "done";

	return (
		<form className="space-y-3" onSubmit={submit}>
			{/* Never disabled: someone without their key must not wait out the timeout. */}
			<ModalHeader title={<Trans>Add a security key</Trans>} onClose={cancel} />
			{touching ? (
				<div
					role="status"
					className={cn(
						"flex flex-col items-center gap-1 py-3 text-center",
						// Easy to miss, and the add waits on it.
						status === "hold-again" && "text-warning",
					)}
				>
					<div className="mb-2 flex size-16 items-center justify-center rounded-full bg-tint/40 text-tint-ink shadow-[inset_0_0_0_1.5px_var(--tint-ink)] motion-safe:animate-pulse">
						<KeyRound className="w-6 h-6" />
					</div>
					<p className="text-base font-semibold">
						{status === "insert" ? (
							<Trans>Insert your security key</Trans>
						) : status === "hold" ? (
							<Trans>Hold your key to the back of your phone, or plug it in</Trans>
						) : status === "hold-still" ? (
							<Trans>Hold the key still until it's done</Trans>
						) : status === "hold-again" ? (
							<Trans>Lift your key, then hold it to the phone again</Trans>
						) : status === "choose" ? (
							<Trans>Touch the key you want to use</Trans>
						) : status === "touch-again" ? (
							<Trans>Touch your security key again</Trans>
						) : (
							<Trans>Touch your security key</Trans>
						)}
					</p>
					{(status === "choose" || status === "touch" || status === "touch-again") && (
						<p className="text-sm text-muted-foreground">
							<Trans>Its light is blinking. Touch it to continue.</Trans>
						</p>
					)}
					{(status === "touch" || status === "touch-again") && (
						<p className="mt-2 text-xs text-muted-foreground">
							{status === "touch" ? <Trans>Touch 1 of 2</Trans> : <Trans>Touch 2 of 2</Trans>}
						</p>
					)}
				</div>
			) : (
				<>
					{keyPin && !choosing && (
						<p className="text-sm text-muted-foreground">
							{target === "android" ? (
								<Trans>
									Enter your key's PIN. Then hold your key to your phone, or plug it in.
								</Trans>
							) : (
								<Trans>Plug your key in, then enter its PIN.</Trans>
							)}
						</p>
					)}
					<TextField
						label={t`Key name (optional)`}
						autoFocus
						startAdornment={<Tag className="w-4 h-4" />}
						value={label}
						onChange={(e) => setLabel(e.target.value)}
						disabled={busy}
					/>
					{hasPasswordSlot ? (
						<PasswordField
							label={t`Master password`}
							startAdornment={<LockIcon className="w-4 h-4" />}
							value={master}
							onChange={(e) => setMaster(e.target.value)}
							error={masterError ?? undefined}
							disabled={busy}
						/>
					) : (
						<p className="text-xs text-muted-foreground">
							<Trans>You'll confirm it's you with one of your keys first.</Trans>
						</p>
					)}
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
								startAdornment={<KeyRound className="w-4 h-4" />}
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
							<p className="rounded-xl bg-muted px-3.5 py-2.5 text-sm">
								<Trans>This key has no PIN yet. Choose one.</Trans>
							</p>
							<PasswordField
								label={t`New PIN`}
								autoComplete="new-password"
								startAdornment={<KeyRound className="w-4 h-4" />}
								value={newPin}
								onChange={(e) => setNewPin(e.target.value)}
								disabled={busy}
							/>
							<div className="space-y-1.5">
								<PasswordField
									label={t`Confirm PIN`}
									autoComplete="new-password"
									startAdornment={<KeyRound className="w-4 h-4" />}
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
				</>
			)}
			{error && <p className="text-xs text-destructive">{error}</p>}
			<div className="flex flex-wrap items-center justify-end gap-2 pt-1">
				{/* Never disabled: someone without their key must not wait out the timeout. */}
				<Button
					type="button"
					variant="text"
					size="none"
					onClick={cancel}
					className="px-2 py-1 text-base"
				>
					<Trans>Cancel</Trans>
				</Button>
				<Button
					type="submit"
					variant="primary"
					size="none"
					disabled={busy || (hasPasswordSlot && !master)}
					className="px-4 py-1.5 text-sm font-semibold"
				>
					{busy ? t`Adding…` : t`Add key`}
				</Button>
			</div>
		</form>
	);
}
