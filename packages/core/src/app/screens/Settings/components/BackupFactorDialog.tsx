import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronRight, FileKey, KeyRound } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { FactorNotProvenError } from "../../../../backup/two-factor-setup";
import { usePlatform } from "../../../../context/PlatformContext";
import type { useBackupTwoFactor } from "../../../../hooks/useBackupTwoFactor";
import { useSecondFactorMessage } from "../../../../hooks/useSecondFactorMessage";
import { keyFileLine, keyFileName, keyFileText, makeKeyFileCode } from "../../../../vault/key-file";
import { SecondFactorError } from "../../../../vault/two-factor";
import { LIST_ROW, RowTile } from "../../../components/list-row";
import { ReauthField } from "../../../components/ReauthField";
import { SecondFactorFields, useSecondFactor } from "../../../components/SecondFactorFields";
import { Button } from "../../../components/ui/button";
import { Modal, ModalHeader } from "../../../components/ui/modal";
import { useReauth } from "../../../hooks/useReauth";
import { saveTextFile } from "../../../save-text-file";
import { SecurityKeyAddForm } from "./SecurityKeyAddForm";

type TwoFactor = ReturnType<typeof useBackupTwoFactor>;

export type FactorStep = "pick" | "security-key" | "key-file";

/** Adding a second factor for backups. The first one turns it on. */
export function BackupFactorDialog({
	step,
	twoFactor,
	onStep,
	onClose,
}: {
	step: FactorStep;
	twoFactor: TwoFactor;
	onStep: (step: FactorStep) => void;
	onClose: () => void;
}) {
	const { t } = useLingui();
	/** The new key file's code. Kept while the dialog is open: a file saved already stays good. */
	const [code, setCode] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	useEffect(() => {
		let live = true;
		void makeKeyFileCode().then((made) => live && setCode(made));
		return () => {
			live = false;
		};
	}, []);

	/** What failed, in words for here. */
	const asSaid = (e: unknown) =>
		e instanceof FactorNotProvenError
			? new Error(t`That didn't open a test backup, so nothing was changed. Try again.`)
			: e;

	if (step === "key-file" && code === null) return null;
	return (
		<Modal
			// A new dialog per step, so each is named by its own heading and starts at its own first field.
			key={`${step}${saved}`}
			open
			onClose={onClose}
			// A click outside would leave a key mid-touch, or a file saved that opens nothing.
			dismissable={step === "pick"}
			className="max-w-sm"
		>
			<div className="px-4.5 pt-4 pb-4.5">
				{step === "pick" ? (
					<PickFactor twoFactor={twoFactor} onPick={onStep} onClose={onClose} />
				) : step === "security-key" ? (
					<SecurityKeyAddForm
						onDone={onClose}
						onCancel={onClose}
						add={async (label, auth, opts) => {
							if (!("password" in auth)) throw new Error("no master password");
							await twoFactor.addSecurityKey(auth.password, label, opts).catch((e: unknown) => {
								throw asSaid(e);
							});
						}}
					/>
				) : saved ? (
					<CheckKeyFile
						onBack={() => setSaved(false)}
						onClose={onClose}
						add={async (password, given) => {
							await twoFactor.addKeyFile(password, code ?? "", given).catch((e: unknown) => {
								throw asSaid(e);
							});
							onClose();
						}}
					/>
				) : (
					<SaveKeyFile code={code ?? ""} onSaved={() => setSaved(true)} onClose={onClose} />
				)}
			</div>
		</Modal>
	);
}

function PickFactor({
	twoFactor,
	onPick,
	onClose,
}: {
	twoFactor: TwoFactor;
	onPick: (step: FactorStep) => void;
	onClose: () => void;
}) {
	const { t } = useLingui();
	const row = (to: FactorStep, icon: ReactNode, title: string, note?: string) => (
		<button type="button" className={LIST_ROW} onClick={() => onPick(to)}>
			<RowTile>{icon}</RowTile>
			<span className="min-w-0 flex-1">
				<span className="block text-base font-semibold leading-tight">{title}</span>
				{note && <span className="block text-xs text-muted-foreground">{note}</span>}
			</span>
			<ChevronRight aria-hidden className="w-4 h-4 text-muted-foreground rtl:rotate-180" />
		</button>
	);
	return (
		<div className="space-y-3">
			<ModalHeader title={<Trans>Second factor for backups</Trans>} onClose={onClose} />
			<p className="text-sm">
				<Trans>
					Restoring requires your master password and a second factor. Unlocking is not affected.
				</Trans>
			</p>
			<div className="-mx-2">
				{twoFactor.canAddKey &&
					row("security-key", <KeyRound className="w-4 h-4" />, t`Security key`)}
				{twoFactor.canAddKeyFile &&
					row(
						"key-file",
						<FileKey className="w-4 h-4" />,
						t`Key file`,
						t`A file you save, or a code you write down`,
					)}
			</div>
		</div>
	);
}

const ACTIONS = "flex flex-wrap items-center justify-end gap-2 pt-1";

function SaveKeyFile({
	code,
	onSaved,
	onClose,
}: {
	code: string;
	onSaved: () => void;
	onClose: () => void;
}) {
	const { t } = useLingui();
	const { shell } = usePlatform();
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	const groups = code.split("-");
	const save = async () => {
		if (saving) return;
		setSaving(true);
		setFailed(false);
		try {
			await saveTextFile(shell, keyFileName(code), keyFileText(code));
		} catch {
			setFailed(true);
		} finally {
			setSaving(false);
		}
	};
	return (
		<div className="space-y-3">
			<ModalHeader title={<Trans>Save your key file</Trans>} onClose={onClose} />
			<p className="text-sm">
				<Trans>Save the file, or write the code down. Keep it away from your backups.</Trans>
			</p>
			<div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-3 rounded-lg bg-input-background px-4 py-4 forced-colors:border">
				<div className="rounded-lg bg-white p-2">
					<QRCodeSVG value={keyFileLine(code)} size={112} marginSize={2} title={t`QR code`} />
				</div>
				<div className="space-y-2.5 text-center">
					<code
						dir="ltr"
						className="block font-mono text-base font-bold tracking-wide leading-relaxed select-all"
					>
						{groups.slice(0, 4).join("-")}-
						<br />
						{groups.slice(4).join("-")}
					</code>
					<Button
						variant="secondary"
						size="sm"
						onClick={() => void save()}
						aria-disabled={saving || undefined}
						className="font-semibold"
					>
						<Trans>Save file</Trans>
					</Button>
				</div>
			</div>
			{failed && (
				<p role="alert" className="text-xs text-destructive">
					<Trans>Couldn't write the file.</Trans>
				</p>
			)}
			<div className={ACTIONS}>
				<Button variant="text" size="none" onClick={onClose} className="px-2 py-1 text-base">
					<Trans>Cancel</Trans>
				</Button>
				<Button
					variant="primary"
					size="none"
					onClick={onSaved}
					className="px-4 py-1.5 text-sm font-semibold"
				>
					<Trans>Continue</Trans>
				</Button>
			</div>
		</div>
	);
}

/** The file back again, so one that wasn't saved is found out now and not at a restore. */
function CheckKeyFile({
	add,
	onBack,
	onClose,
}: {
	add: (password: string, given: string) => Promise<void>;
	onBack: () => void;
	onClose: () => void;
}) {
	const { t } = useLingui();
	const reauth = useReauth();
	const file = useSecondFactor({ keyFile: true, securityKey: false });
	const inWords = useSecondFactorMessage();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy || !reauth.ready) return;
		setError(null);
		const given = file.take();
		if (given?.kind !== "key-file") return;
		setBusy(true);
		try {
			await add(reauth.value, given.text);
		} catch (err) {
			setBusy(false);
			if (reauth.takeError(err)) return;
			const said =
				err instanceof SecondFactorError && err.reason === "other-key-file"
					? new SecondFactorError(err.reason, t`That isn't the key file you just saved.`)
					: inWords(err);
			if (!file.takeError(said)) setError(said instanceof Error ? said.message : String(said));
		}
	};

	return (
		<form className="space-y-3" onSubmit={submit}>
			<ModalHeader title={<Trans>Check your key file</Trans>} onClose={onClose} disabled={busy} />
			<p className="text-sm">
				<Trans>Select your key file to check its validity</Trans>
			</p>
			<ReauthField reauth={reauth} disabled={busy} autoFocus />
			<SecondFactorFields input={file} busy={busy} />
			{error && (
				<p role="alert" className="text-xs text-destructive">
					{error}
				</p>
			)}
			<div className={ACTIONS}>
				<Button
					variant="text"
					size="none"
					onClick={onBack}
					disabled={busy}
					className="px-2 py-1 text-base"
				>
					<Trans>Back</Trans>
				</Button>
				<Button
					type="submit"
					variant="primary"
					size="none"
					disabled={busy || !reauth.ready}
					className="px-4 py-1.5 text-sm font-semibold"
				>
					{busy ? t`Checking…` : t`Continue`}
				</Button>
			</div>
		</form>
	);
}
