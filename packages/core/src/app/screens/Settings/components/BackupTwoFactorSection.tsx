import { Trans, useLingui } from "@lingui/react/macro";
import { FileKey, KeyRound } from "lucide-react";
import { type FormEvent, useCallback, useState } from "react";
import { useCan } from "../../../../context/PlatformContext";
import { useBackupTwoFactor } from "../../../../hooks/useBackupTwoFactor";
import { useVault } from "../../../../hooks/useVault";
import { keyFileId } from "../../../../vault/key-file";
import type { TwoFactorRecord } from "../../../../vault/two-factor-records";
import { twoFactorWaiting } from "../../../components/backup-blocked";
import { ReauthField } from "../../../components/ReauthField";
import { Button } from "../../../components/ui/button";
import { InlineConfirm } from "../../../components/ui/inline-confirm";
import { Toggle } from "../../../components/ui/toggle";
import { usePopOut } from "../../../hooks/usePopOut";
import { useReauth } from "../../../hooks/useReauth";
import { useWebauthnHandoff, type WebauthnHandoff } from "../../../hooks/useWebauthnHandoff";
import { BackupFactorDialog, type FactorStep } from "./BackupFactorDialog";
import { Row, Section } from "./primitives";

/** Whether this vault's backups need a second factor, and which ones they take. Renders itself away
 * with the feature off, and for a vault with no master password to put one beside. */
export function BackupTwoFactorSection() {
	const { t } = useLingui();
	const twoFactor = useBackupTwoFactor();
	const { state, canAddKey, canAddKeyFile } = twoFactor;
	const { hasPasswordSlot } = useVault();
	const [step, setStep] = useState<FactorStep | null>(null);
	/** The switch was pressed, and asks who is there first. */
	const [asking, setAsking] = useState<"on" | "off" | null>(null);

	const onResume = useCallback((intent: WebauthnHandoff) => {
		if (intent.webauthn === "backup-factor") setStep(intent.factor);
	}, []);
	const { mustHandOff, handOff } = useWebauthnHandoff(onResume, state !== null);
	const { canPopOut } = usePopOut();
	const pickerNeedsWindow = useCan("filePickerNeedsWindow") && canPopOut;
	const goTo = (next: FactorStep) => {
		if (next !== "pick" && (next === "security-key" ? mustHandOff : pickerNeedsWindow)) {
			setStep(null);
			handOff({ webauthn: "backup-factor", factor: next });
			return;
		}
		setStep(next);
	};

	if (!state) return null;
	if (state.vaultHasIt) {
		return (
			<Section title={t`Two-factor`}>
				<Row title={t`Two-factor`} subtitle={t`On for this vault, so its backups need it too`}>
					<span className="text-xs text-muted-foreground">
						<Trans>On</Trans>
					</span>
				</Row>
			</Section>
		);
	}
	const { on, waiting, factors } = state;
	if (!on && !hasPasswordSlot) return null;

	const canAdd = hasPasswordSlot && (canAddKey || canAddKeyFile);
	const turningOn = asking === "on" && factors.length > 0;
	return (
		<Section title={t`Two-factor`}>
			<Row
				title={t`Two-factor for backups`}
				subtitle={t`Restoring your backup requires your master password and a second factor`}
			>
				<Toggle
					checked={on}
					onChange={(next) => {
						if (asking) setAsking(null);
						else if (!next) setAsking("off");
						else if (factors.length > 0) setAsking("on");
						else setStep("pick");
					}}
					label={t`Two-factor for backups`}
				/>
			</Row>
			{waiting && (
				<p role="status" className="!mt-2 text-xs text-warning">
					{twoFactorWaiting(waiting)}
				</p>
			)}
			{(on || turningOn) && (factors.length > 0 || canAdd) && (
				<ul className="!mt-2 space-y-1.5">
					{factors.map((f) => (
						<FactorRow
							key={f.setting}
							factor={f}
							// The last one stays while it's on: turning it off says what that does.
							onRemove={on && factors.length === 1 ? undefined : () => twoFactor.remove(f.setting)}
						/>
					))}
					{canAdd && (
						<li>
							<Button
								variant="text"
								size="none"
								className="text-xs"
								onClick={() => setStep("pick")}
							>
								{factors.length > 0 ? (
									<Trans>Add another</Trans>
								) : (
									<Trans>Add a second factor</Trans>
								)}
							</Button>
						</li>
					)}
				</ul>
			)}
			{(asking === "off" || turningOn) && (
				<SwitchForm
					key={asking}
					on={turningOn}
					onSubmit={async (reauth) => {
						if (turningOn) await twoFactor.turnOn(reauth.value);
						else await twoFactor.turnOff(reauth.auth());
						setAsking(null);
					}}
					onCancel={() => setAsking(null)}
				/>
			)}
			{step && (
				<BackupFactorDialog
					step={step}
					twoFactor={twoFactor}
					onStep={goTo}
					onClose={() => {
						setStep(null);
						setAsking(null);
					}}
				/>
			)}
		</Section>
	);
}

function FactorRow({
	factor: { record },
	onRemove,
}: {
	factor: TwoFactorRecord;
	onRemove?: () => Promise<void>;
}) {
	const { t } = useLingui();
	const [removing, setRemoving] = useState(false);
	const isKey = record.kind === "security-key";
	const Icon = isKey ? KeyRound : FileKey;
	const label = isKey ? record.label : t`Key file`;
	return (
		<li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-lg bg-muted px-3 py-2 text-xs">
			<span className="flex min-w-0 items-center gap-2">
				<Icon aria-hidden className="w-3.5 h-3.5 shrink-0 text-muted-foreground" />
				<span className="truncate">{label}</span>
				{/* A key file's own name ends in this, which tells two of them apart. */}
				{!removing && (
					<span className="shrink-0 text-muted-foreground">
						{isKey ? t`security key` : keyFileId(record.code)}
					</span>
				)}
			</span>
			{onRemove && (
				<InlineConfirm
					className="shrink-0"
					armed={removing}
					onArmedChange={setRemoving}
					confirmLabel={<Trans>Remove</Trans>}
					busyLabel={<Trans>Removing…</Trans>}
					onConfirm={onRemove}
					trigger={(arm) => (
						<Button
							variant="link"
							size="none"
							onClick={arm}
							className="transition-colors hover:text-destructive"
							aria-label={t`Remove ${label}`}
							title={t`Remove ${label}`}
						>
							×
						</Button>
					)}
				/>
			)}
		</li>
	);
}

/** Who is at the device, asked where the switch is. */
function SwitchForm({
	on,
	onSubmit,
	onCancel,
}: {
	on: boolean;
	onSubmit: (reauth: ReturnType<typeof useReauth>) => Promise<void>;
	onCancel: () => void;
}) {
	const { t } = useLingui();
	const reauth = useReauth();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy || !reauth.ready) return;
		setBusy(true);
		setError(null);
		try {
			await onSubmit(reauth);
		} catch (err) {
			setBusy(false);
			if (!reauth.takeError(err)) setError(err instanceof Error ? err.message : String(err));
		}
	};
	return (
		<form className="space-y-2" onSubmit={submit}>
			<ReauthField reauth={reauth} disabled={busy} autoFocus />
			{error && (
				<p role="alert" className="text-xs text-destructive">
					{error}
				</p>
			)}
			<div className="flex flex-wrap items-center gap-2">
				<Button type="submit" variant="primary" size="sm" disabled={busy || !reauth.ready}>
					{on ? t`Turn on` : t`Turn off`}
				</Button>
				<Button variant="secondary" size="sm" onClick={onCancel} disabled={busy}>
					<Trans>Cancel</Trans>
				</Button>
			</div>
		</form>
	);
}
