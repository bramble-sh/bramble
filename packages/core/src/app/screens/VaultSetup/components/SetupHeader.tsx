import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "../../../components/ui/button";
import type { VaultSetupMode } from "../types";

interface SetupHeaderProps {
	mode: VaultSetupMode;
	/** Compact presentation for the single-window mobile host. */
	mobile?: boolean;
	/** Adding a parallel vault (vaults already exist), not first-run setup. */
	adding?: boolean;
	/** Leave the first screen for the app: Cancel, at the title's left. Absent with no way back. */
	onCancel?: () => void;
	/** Back from a form to the first screen, in the same place. */
	onBack?: () => void;
	disabled?: boolean;
}

export function SetupHeader({
	mode,
	mobile,
	adding,
	onCancel,
	onBack,
	disabled,
}: SetupHeaderProps) {
	const { t } = useLingui();
	const choosing = mode === "choose";
	const leave = choosing ? onCancel : onBack;
	const subtitle =
		mode === "choose"
			? null
			: mode === "desktop"
				? t`Use the vault from the Bramble desktop app on this computer.`
				: mode === "join"
					? t`Enter the pairing code from your other device to sync its vault onto this one.`
					: mode === "restore"
						? t`Open a Bramble backup, or bring your passwords from another app.`
						: adding
							? t`A new vault alongside your others, with its own master password.`
							: t`Pick a master password to protect your vault.`;
	return (
		<div className="px-5 mb-4 text-center">
			<div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
				<div className="justify-self-start">
					{leave && (
						<Button
							variant="text"
							size="none"
							onClick={leave}
							disabled={disabled}
							className="py-1 text-base"
						>
							{choosing ? <Trans>Cancel</Trans> : <Trans>Back</Trans>}
						</Button>
					)}
				</div>
				<h1 className="font-heading leading-tight text-xl">
					{mode === "choose" ? (
						<Trans>Add a vault</Trans>
					) : mode === "desktop" ? (
						<Trans>Link your desktop app</Trans>
					) : mode === "join" ? (
						<Trans>Join a device</Trans>
					) : mode === "restore" ? (
						<Trans>Restore or import</Trans>
					) : (
						<Trans>Create a new vault</Trans>
					)}
				</h1>
			</div>
			{subtitle && (
				<p
					className={`mx-auto mt-1.5 max-w-[24rem] text-muted-foreground ${mobile ? "text-base" : "text-sm"}`}
				>
					{subtitle}
				</p>
			)}
		</div>
	);
}
