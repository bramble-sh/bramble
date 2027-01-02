import { Trans, useLingui } from "@lingui/react/macro";
import { Monitor } from "lucide-react";
import { useEffect, useState } from "react";
import { usePlatform } from "../../../../context/PlatformContext";
import type { LinkFrom } from "../../../../sync/link-outcome";
import { SasDisplay } from "../../../components/SasDisplay";
import { StateScreen } from "../../../components/StateScreen";
import { BackButton } from "../../../components/ui/back-button";
import { Button } from "../../../components/ui/button";
import { PasswordField } from "../../../components/ui/password-field";
import { useDesktopLink } from "../../../hooks/useDesktopLink";

/**
 * Link the desktop app from the setup screen, so its vault becomes this browser's vault.
 * The same flow as Settings > Desktop app, through useDesktopLink. No pop-out: the setup screen
 * is a full tab that stays open while the user switches to the desktop app.
 */
export function DesktopLinkCard({
	from,
	header,
	onBack,
	onLinked,
}: {
	from: LinkFrom;
	/** The setup screen's heading, over the step that is a form. */
	header?: React.ReactNode;
	onBack: () => void;
	/** The desktop's vault has arrived and opened. */
	onLinked?: () => void;
}) {
	const { desktopLink } = usePlatform();
	const { t } = useLingui();
	const link = useDesktopLink({ from });
	const [allowed, setAllowed] = useState<boolean | undefined>(undefined);
	const [password, setPassword] = useState("");

	useEffect(() => {
		void (async () => {
			setAllowed(desktopLink?.permission ? await desktopLink.permission.granted() : true);
		})();
	}, [desktopLink]);

	/** The grant reloads the page (see DesktopLinkSection); the URL brings the user back here. */
	const allow = async () => {
		if (!desktopLink?.permission) return;
		history.replaceState(null, "", "?setup=desktop");
		if (await desktopLink.permission.request().catch(() => false)) location.reload();
		else link.setError?.(t`Bramble needs that permission to talk to the desktop app.`);
	};

	const failure = (link.error || link.claimFailed) && (
		<>
			{link.error && <p className="text-xs text-destructive">{link.error}</p>}
			{link.claimFailed && (
				<Button variant="secondary" disabled={link.busy} onClick={() => void link.retryClaim()}>
					<Trans>Try again</Trans>
				</Button>
			)}
		</>
	);

	/** One message in the middle of the screen, under no heading of its own. */
	let message: React.ReactNode;
	let body: React.ReactNode;
	if (link.joining && !link.joinSas) {
		message = (
			<StateScreen
				icon={Monitor}
				title={<Trans>Copying your desktop app's vault…</Trans>}
				text={<Trans>Keep the desktop app open until this finishes.</Trans>}
				busy
			>
				{failure}
			</StateScreen>
		);
	} else if (link.joining && link.joinSas) {
		message = (
			<StateScreen
				title={<Trans>Check this matches</Trans>}
				content={<SasDisplay digits={link.joinSas.digits} emoji={link.joinSas.emoji} large />}
				text={<Trans>Approve in the desktop app, only if it shows the same symbols.</Trans>}
				busy
			>
				{failure}
			</StateScreen>
		);
	} else if (allowed === false) {
		message = (
			<StateScreen
				icon={Monitor}
				title={<Trans>Link your desktop app</Trans>}
				text={<Trans>Your browser will ask for permission to talk to the desktop app.</Trans>}
				actions={
					<Button variant="primary" onClick={() => void allow()}>
						<Trans>Allow and continue</Trans>
					</Button>
				}
			>
				{failure}
			</StateScreen>
		);
	} else if (link.linking) {
		message = (
			<StateScreen
				title={<Trans>Check these match your desktop app</Trans>}
				content={
					<SasDisplay digits={link.linking.sas.digits} emoji={link.linking.sas.emoji} large />
				}
				text={
					link.awaitingApp ? (
						<Trans>Waiting for the desktop app…</Trans>
					) : (
						<Trans>
							Confirm here and approve in the desktop app, only if both show the same symbols.
						</Trans>
					)
				}
				busy={link.awaitingApp}
				actions={
					!link.awaitingApp && (
						<>
							<Button
								variant="secondary"
								disabled={link.busy}
								onClick={() => void link.answer(false)}
							>
								<Trans>They don't match</Trans>
							</Button>
							<Button disabled={link.busy} onClick={() => void link.answer(true)}>
								<Trans>They match</Trans>
							</Button>
						</>
					)
				}
			>
				{failure}
			</StateScreen>
		);
	} else if (link.invite) {
		body = (
			<form
				className="space-y-3"
				onSubmit={(e) => {
					e.preventDefault();
					void link.accept(password).then((joined) => {
						if (joined) onLinked?.();
					});
				}}
			>
				<p className="text-sm text-muted-foreground">
					{link.summary ? (
						<Trans>
							Enter the master password of {link.summary.name}, the vault in your desktop app. This
							browser will use it too.
						</Trans>
					) : (
						<Trans>
							Enter the master password of the vault in your desktop app. This browser will use it
							too.
						</Trans>
					)}
				</p>
				<PasswordField
					label={t`Master password`}
					value={password}
					autoFocus
					onChange={(e) => setPassword(e.target.value)}
				/>
				{link.inviteError && <p className="text-xs text-destructive">{link.inviteError}</p>}
				<Button type="submit" fullWidth disabled={link.joining || !password}>
					<Trans>Link</Trans>
				</Button>
			</form>
		);
	} else {
		message = (
			<StateScreen
				icon={Monitor}
				title={<Trans>Link your desktop app</Trans>}
				text={
					<Trans>
						In the desktop app, open Settings → Sync → Browsers, choose Connect a browser, then
						press Link here.
					</Trans>
				}
				actions={
					<Button variant="primary" disabled={link.busy} onClick={() => void link.start()}>
						<Trans>Link</Trans>
					</Button>
				}
			>
				{failure}
			</StateScreen>
		);
	}

	const back = !link.joining && (
		<BackButton
			onClick={() => {
				// Leaving a link without the vault is half a pairing, so it goes too.
				void link.abandon();
				onBack();
			}}
		/>
	);

	if (message)
		return (
			<div className="flex flex-1 flex-col px-5">
				{back}
				{message}
			</div>
		);
	return (
		<>
			{header}
			<div className="px-5 pt-4">
				<div className="space-y-4 rounded-xl border border-border bg-card/50 p-5">
					{back}
					{body}
					{failure}
				</div>
			</div>
		</>
	);
}
