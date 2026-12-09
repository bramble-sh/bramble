import { Trans, useLingui } from "@lingui/react/macro";
import { BrambleGlyph } from "../../../components/BrambleGlyph";
import { Button } from "../../../components/ui/button";
import type { VaultSetupMode } from "../types";

interface SetupHeaderProps {
	mode: VaultSetupMode;
	/** Compact presentation for the single-window mobile host. */
	mobile?: boolean;
	/** Adding a parallel vault (vaults already exist), not first-run setup. */
	adding?: boolean;
	/** Back to the app: a Cancel at the title's left. */
	onCancel?: () => void;
}

export function SetupHeader({ mode, mobile, adding, onCancel }: SetupHeaderProps) {
	const { t } = useLingui();
	const subtitle =
		mode === "desktop"
			? t`Use the vault from the Bramble desktop app on this computer.`
			: mode === "join"
				? t`Enter the pairing code from your other device to sync its vault onto this one.`
				: mode === "restore"
					? t`Open an encrypted .bramble backup and make it the vault on this device.`
					: adding
						? t`A new vault alongside your others, with its own master password.`
						: t`Pick a master password to protect your vault.`;
	return (
		<div className="px-5 mb-4 text-center">
			{/* The first vault's setup opens on the mark; one more is a form like any other. */}
			{!adding && <BrambleGlyph className="w-14 h-14 text-foreground mt-2 mb-3 inline-block" />}
			<div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
				<div className="justify-self-start">
					{onCancel && (
						<Button variant="text" size="none" onClick={onCancel} className="py-1 text-base">
							<Trans>Cancel</Trans>
						</Button>
					)}
				</div>
				<h1 className={`font-heading leading-tight ${adding ? "text-xl" : "text-2xl"}`}>
					{mode === "desktop" ? (
						<Trans>Link your desktop app</Trans>
					) : mode === "join" ? (
						<Trans>Join a device</Trans>
					) : mode === "restore" ? (
						<Trans>Restore a backup</Trans>
					) : adding ? (
						<Trans>Add a vault</Trans>
					) : (
						<Trans>Set up your vault</Trans>
					)}
				</h1>
			</div>
			<p
				className={`mx-auto mt-1.5 max-w-[24rem] text-muted-foreground ${mobile ? "text-base" : "text-sm"}`}
			>
				{subtitle}
			</p>
		</div>
	);
}
