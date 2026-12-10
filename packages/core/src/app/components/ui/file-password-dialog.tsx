import { Trans, useLingui } from "@lingui/react/macro";
import { Loader2, LockIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useWeakPassword } from "../../../hooks/usePasswordStrength";
import { ReauthFailedError } from "../../../vault/reauth";
import { usePasswordFloor } from "../../hooks/usePasswordFloor";
import { Button } from "./button";
import { Modal, ModalHeader } from "./modal";
import { PasswordField } from "./password-field";
import { PasswordStrengthMeter } from "./password-strength-meter";
import { WeakPasswordNotice } from "./weak-password-notice";

interface FilePasswordDialogProps {
	open: boolean;
	onClose: () => void;
	title: ReactNode;
	/** What the file is and what the password does. */
	description: ReactNode;
	/** Optional extra line, e.g. how many entries are going in. */
	detail?: ReactNode;
	submitLabel: ReactNode;
	busyLabel: ReactNode;
	/** Ask for the master password too, above the file's own, and hand it to `onSubmit`. */
	askMasterPassword?: boolean;
	/** Rejections surface as the field error (a ReauthFailedError as the master password's);
	 * resolving shows the reminder to delete the file. */
	onSubmit: (password: string, masterPassword: string) => Promise<void>;
	/** The file was written and the user has read the reminder. Defaults to `onClose`. */
	onDone?: () => void;
}

/**
 * Collects a password that protects an exported file. Deliberately not the master password:
 * the file is meant to leave this device. Confirmed twice because nothing can recover it, and
 * held to the master password's rules (a length floor, and a weak one only once the user says
 * so) because whoever gets the file can guess at it offline for as long as they like. For the
 * same reason, once it's written the user is asked to delete it when done: on the extension it
 * lands in Downloads with no dialog of its own.
 */
export function FilePasswordDialog({
	open,
	onClose,
	title,
	description,
	detail,
	submitLabel,
	busyLabel,
	askMasterPassword = false,
	onSubmit,
	onDone = onClose,
}: FilePasswordDialogProps) {
	const { t } = useLingui();
	const [master, setMaster] = useState("");
	const [masterError, setMasterError] = useState<string | null>(null);
	const [password, setPassword] = useState("");
	const [confirm, setConfirm] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [saved, setSaved] = useState(false);
	const floor = usePasswordFloor();
	const weak = useWeakPassword(password);
	const [acceptedWeak, setAcceptedWeak] = useState(false);

	const reset = () => {
		setMaster("");
		setMasterError(null);
		setPassword("");
		setConfirm("");
		setError(null);
		setAcceptedWeak(false);
		setSaved(false);
	};
	const close = () => {
		reset();
		onClose();
	};
	const done = () => {
		reset();
		onDone();
	};

	const submit = async (e: React.SyntheticEvent) => {
		e.preventDefault();
		if (askMasterPassword && !master) return;
		if (!password) {
			setError(t`Choose a password for the exported file.`);
			return;
		}
		const tooShort = floor(password);
		if (tooShort !== true) {
			setError(tooShort);
			return;
		}
		if (password !== confirm) {
			setError(t`Those passwords don't match.`);
			return;
		}
		if (weak && !acceptedWeak) return;
		setError(null);
		setMasterError(null);
		setBusy(true);
		try {
			await onSubmit(password, master);
			setSaved(true);
		} catch (err) {
			if (askMasterPassword && err instanceof ReauthFailedError) setMasterError(err.message);
			else setError(err instanceof Error ? err.message : t`Couldn't write the file.`);
		} finally {
			setBusy(false);
		}
	};

	if (saved) {
		return (
			<Modal open={open} onClose={done} className="max-w-md">
				<div className="px-4.5 pt-4 pb-4.5 space-y-3">
					<ModalHeader title={title} onClose={done} />
					<p className="text-sm">
						<Trans>
							File saved. Delete it once you're done with it: anyone who gets a copy can keep
							guessing its password.
						</Trans>
					</p>
					<div className="flex justify-end pt-1 text-large:*:grow">
						<Button
							variant="primary"
							size="none"
							onClick={done}
							className="px-4 py-1.5 text-sm font-semibold"
						>
							<Trans>Done</Trans>
						</Button>
					</div>
				</div>
			</Modal>
		);
	}

	return (
		<Modal open={open} onClose={close} className="max-w-md">
			<form onSubmit={submit} className="px-4.5 pt-4 pb-4.5 space-y-3">
				<div className="space-y-1.5">
					<ModalHeader title={title} onClose={close} disabled={busy} />
					<p className="text-sm text-muted-foreground">{description}</p>
					{detail && <p className="text-sm text-muted-foreground">{detail}</p>}
				</div>
				{askMasterPassword && (
					<PasswordField
						label={t`Master password`}
						startAdornment={<LockIcon className="w-4 h-4" />}
						autoFocus
						value={master}
						onChange={(e) => setMaster(e.target.value)}
						error={masterError ?? undefined}
					/>
				)}
				<div>
					<PasswordField
						label={t`Password for the file`}
						startAdornment={<LockIcon className="w-4 h-4" />}
						autoFocus={!askMasterPassword}
						value={password}
						onChange={(e) => setPassword(e.target.value)}
					/>
					<PasswordStrengthMeter value={password} />
				</div>
				<PasswordField
					label={t`Confirm password`}
					startAdornment={<LockIcon className="w-4 h-4" />}
					value={confirm}
					onChange={(e) => setConfirm(e.target.value)}
					error={error ?? undefined}
				/>
				{weak && (
					<WeakPasswordNotice
						message={t`This password is weak. Anyone who gets this file could crack it offline.`}
						accepted={acceptedWeak}
						onAccept={setAcceptedWeak}
					/>
				)}
				<div className="flex flex-wrap items-center justify-end gap-2 pt-1 text-large:*:grow">
					<Button
						variant="text"
						size="none"
						type="button"
						onClick={close}
						disabled={busy}
						className="px-2 py-1 text-base"
					>
						<Trans>Cancel</Trans>
					</Button>
					<Button
						variant="primary"
						size="none"
						type="submit"
						disabled={busy || (weak && !acceptedWeak) || (askMasterPassword && !master)}
						className="px-4 py-1.5 text-sm font-semibold"
					>
						{busy ? (
							<>
								<Loader2 className="w-3.5 h-3.5 animate-spin" />
								{busyLabel}
							</>
						) : (
							submitLabel
						)}
					</Button>
				</div>
			</form>
		</Modal>
	);
}
