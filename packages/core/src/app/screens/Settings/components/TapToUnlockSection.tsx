import { Trans, useLingui } from "@lingui/react/macro";
import { Fingerprint, KeyRound, Tag, Zap } from "lucide-react";
import { useCallback, useState } from "react";
import { SecurityKeyError } from "../../../../adapters/security-key";
import { useCan } from "../../../../context/PlatformContext";
import { useSyncedSettings } from "../../../../hooks/synced-settings";
import { useFlag } from "../../../../hooks/useFlag";
import { usePrefs } from "../../../../hooks/usePrefs";
import { useVault } from "../../../../hooks/useVault";
import { useVaultRegistry } from "../../../../hooks/useVaultRegistry";
import { givenDeviceName } from "../../../../sync/device-names";
import { browserName, isMac, isWindows } from "../../../../util/device-label";
import type { WebauthnKeyMeta } from "../../../../vault/slot-policy";
import { displayLabel } from "../../../../vault/vault-registry";
import type { WebauthnKeyKind } from "../../../../vault/webauthn-ceremony";
import { ReauthField } from "../../../components/ReauthField";
import { Button } from "../../../components/ui/button";
import { InlineConfirm } from "../../../components/ui/inline-confirm";
import { Modal, ModalHeader } from "../../../components/ui/modal";
import { TextField } from "../../../components/ui/text-field";
import { Toggle } from "../../../components/ui/toggle";
import { useReauth } from "../../../hooks/useReauth";
import { securityKeyErrorText } from "../../../hooks/useSecurityKeyPin";
import { useWebauthnHandoff, type WebauthnHandoff } from "../../../hooks/useWebauthnHandoff";
import { Row } from "./primitives";
import { SecurityKeyAddForm } from "./SecurityKeyAddForm";

/**
 * Touch ID / Windows Hello and security keys in one list, because they are one mechanism: both
 * derive a KEK from the WebAuthn PRF extension and mint the same webauthn slot. Only the
 * registration ceremony differs, and incompatibly (see webauthn-ceremony.ts), which is why Add
 * asks which one rather than letting the OS dialog decide.
 *
 * Each option shows where its kind of key can be added: Touch ID / Windows Hello in the browsers,
 * security keys wherever `securityKeys` is on. See docs/security-keys-desktop-firefox.md.
 *
 * A new key is a new way in, so adding one asks again who is at the device (useReauth): a device
 * left unlocked must not be enough to add a stranger's.
 *
 * A security key that travels unlocks on every device of the sync group, and removing it removes it
 * on all of them. See docs/security-key-sync.md.
 */
export function TapToUnlockSection() {
	const { webauthnKeys, registerWebauthnKey, revokeWebauthnKey } = useVault();
	const reauth = useReauth();
	const canPlatformKeys = useCan("platformKeys");
	const canSecurityKeys = useCan("securityKeys");
	const { prefs, update } = usePrefs();
	const { vaults, activeId } = useVaultRegistry();
	const { settings } = useSyncedSettings();
	// Off, a security key stays on the device that added it and its row says nothing of where.
	const keySync = useFlag("securityKeySync");
	const { t } = useLingui();
	const [adding, setAdding] = useState(false);
	const [label, setLabel] = useState("");
	const [busy, setBusy] = useState<WebauthnKeyKind | null>(null);
	const [error, setError] = useState<string | null>(null);
	// The key being asked about: its "where it lives" note makes way for the buttons.
	const [removingId, setRemovingId] = useState<string | null>(null);
	// A key being added again (an older key, a key read without its PIN): the old one goes once the new
	// one is in.
	const [replacing, setReplacing] = useState<WebauthnKeyMeta | null>(null);

	const handleRevoke = useCallback(
		async (slotIdB64: string) => {
			setError(null);
			try {
				await revokeWebauthnKey(slotIdB64);
			} catch (err) {
				setError(String(err instanceof Error ? err.message : err));
			}
		},
		[revokeWebauthnKey],
	);

	const runRegister = useCallback(
		async (kind: WebauthnKeyKind, named: string) => {
			setError(null);
			setBusy(kind);
			try {
				// The other kind of key is one more way in, not that key again.
				const replaces = replacing?.kind === kind ? replacing.slotIdB64 : null;
				if (replaces) await registerWebauthnKey(named, kind, reauth.auth(), { replaces });
				else await registerWebauthnKey(named, kind, reauth.auth());
				setLabel("");
				reauth.reset();
				setAdding(false);
				setReplacing(null);
				if (replaces) await handleRevoke(replaces);
			} catch (err) {
				if (reauth.takeError(err)) return;
				// A key this vault already has is the one refusal with words of its own here.
				setError(
					err instanceof SecurityKeyError
						? securityKeyErrorText(err, "add")
						: String(err instanceof Error ? err.message : err),
				);
			} finally {
				setBusy(null);
			}
		},
		[registerWebauthnKey, handleRevoke, reauth, replacing],
	);

	// Resume a registration the popup could not host (Firefox); no-op everywhere else. The name
	// travels with it so the user does not retype what they already entered. The master password
	// does not travel, so the dialog opens again here to ask again who is there, and adds from there.
	const onResume = useCallback((intent: WebauthnHandoff) => {
		if (intent.webauthn !== "register") return;
		setAdding(true);
		setLabel(intent.label);
	}, []);
	const { mustHandOff, handOff } = useWebauthnHandoff(onResume);
	// Asked only where this window adds the key itself: a handoff asks in the window it opens.
	const asks = !mustHandOff;

	const closeAdd = () => {
		if (busy !== null) return;
		setAdding(false);
		setReplacing(null);
		setLabel("");
		reauth.reset();
		setError(null);
	};

	const handleAdd = (kind: WebauthnKeyKind) => {
		const named = label.trim() || (kind === "platform" ? defaultPlatformName() : t`Security key`);
		if (mustHandOff) {
			handOff({ webauthn: "register", kind, label: named });
			return;
		}
		void runRegister(kind, named);
	};

	// Which browser and vault, so Bramble Desktop can list each one it holds a key for.
	const defaultPlatformName = () => {
		const index = vaults.findIndex((v) => v.id === activeId);
		const vault = index >= 0 ? displayLabel(vaults[index]!, index) : "";
		return vault ? `${browserName()} · ${vault}` : browserName();
	};

	// The name the adding device has now, else what it called itself when it added the key.
	const addedOn = (deviceId: string, fallback: string | undefined) => {
		const name = givenDeviceName(settings, deviceId) || fallback;
		return name ? t`Added on ${name}` : t`Added on another device`;
	};

	const addAgain = (key: WebauthnKeyMeta) => {
		setError(null);
		setReplacing(key);
		setLabel(key.label);
		setAdding(true);
	};

	/** The security-key form is done, with the key in or not. */
	const closeForm = (added: boolean) => {
		setAdding(false);
		setReplacing(null);
		if (added && replacing) void handleRevoke(replacing.slotIdB64);
	};

	return (
		<>
			<div>
				<Row
					icon={<Fingerprint className="w-4 h-4 text-primary" />}
					// The apps have a Touch ID / Windows Hello row of their own right below this one.
					title={
						canPlatformKeys && isMac()
							? t`Security keys and Touch ID`
							: canPlatformKeys && isWindows()
								? t`Security keys and Windows Hello`
								: t`Security keys`
					}
					subtitle={
						!canPlatformKeys
							? t`Use a security key, like a YubiKey`
							: canSecurityKeys
								? t`Use Touch ID, Windows Hello or a security key, like a YubiKey`
								: t`Use Touch ID or Windows Hello`
					}
				>
					<Button
						variant="secondary"
						size="sm"
						onClick={() => {
							setError(null);
							setAdding(true);
						}}
					>
						<Trans>Add</Trans>
					</Button>
				</Row>

				{webauthnKeys.length > 0 && (
					<ul className="mt-2 space-y-1.5">
						{webauthnKeys.map((k) => (
							<li
								key={k.slotIdB64}
								className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-xs rounded-lg bg-muted px-3 py-2"
							>
								<span className="flex items-center gap-2 min-w-0">
									{k.kind === "platform" ? (
										<Fingerprint className="w-3.5 h-3.5 shrink-0 text-muted-foreground" />
									) : (
										<KeyRound className="w-3.5 h-3.5 shrink-0 text-muted-foreground" />
									)}
									<span className="truncate">{k.label}</span>
									{/* Where this key actually works. Apple Passwords syncs across the account, so
									    one registration covers every Mac; Windows Hello is bound to the machine. A
									    security key travels with the vault, except Chrome's older ones. */}
									{removingId !== k.slotIdB64 && (k.kind === "platform" || keySync) && (
										<span className="text-muted-foreground shrink-0">
											{k.heldByBramble
												? t`in Bramble Desktop`
												: k.synced || k.travels
													? t`all your devices`
													: k.browserOnly
														? t`this browser only`
														: t`this device only`}
										</span>
									)}
								</span>
								<InlineConfirm
									className="shrink-0"
									armed={removingId === k.slotIdB64}
									onArmedChange={(armed) => setRemovingId(armed ? k.slotIdB64 : null)}
									confirmLabel={
										k.travels ? <Trans>Remove from all devices</Trans> : <Trans>Remove</Trans>
									}
									busyLabel={<Trans>Removing…</Trans>}
									onConfirm={() => handleRevoke(k.slotIdB64)}
									trigger={(arm) => (
										<Button
											variant="link"
											size="none"
											onClick={arm}
											className="hover:text-destructive transition-colors"
											aria-label={t`Remove ${k.label}`}
											title={t`Remove ${k.label}`}
										>
											×
										</Button>
									)}
								/>
								{/* Under the rpID from before the unlock keys had their own (markOldKeys). Or added
								    before keys had to use their PIN, and read without it since: a thief holding the
								    key needs no PIN. Adding it again settles both. */}
								{k.olderKey ? (
									<p className="basis-full text-muted-foreground">
										<Trans>Older key. Add it again for better protection.</Trans>
									</p>
								) : (
									k.kind === "securityKey" &&
									k.uv === false && (
										<p className="basis-full text-muted-foreground">
											<Trans>PIN not used. Add this key again to use its PIN.</Trans>
										</p>
									)
								)}
								{k.addedBy && (
									<p className="basis-full text-muted-foreground">
										{addedOn(k.addedBy, k.addedOn)}
									</p>
								)}
								{k.keptHere && (
									<p className="basis-full text-muted-foreground">
										<Trans>
											Removed on another device, but kept here as your only way in. Turn on a master
											password to remove it.
										</Trans>
									</p>
								)}
								{/* Adding it again puts it under the shared rpID, so a security key travels; the old
								    one goes. */}
								{!mustHandOff &&
									(k.kind === "platform" ? canPlatformKeys : canSecurityKeys) &&
									(k.olderKey || k.browserOnly || (k.kind === "securityKey" && k.uv === false)) && (
										<Button
											variant="link"
											size="none"
											className="basis-full justify-start text-xs"
											onClick={() => addAgain(k)}
										>
											{k.browserOnly ? (
												<Trans>Add again to use it on all your devices</Trans>
											) : (
												<Trans>Add again</Trans>
											)}
										</Button>
									)}
							</li>
						))}
					</ul>
				)}
			</div>

			{/* The unlock screen's auto-prompt (#180), which only ever asks a key of this device's,
			    and never where the ceremony needs its own window. */}
			{!mustHandOff && webauthnKeys.some((k) => k.kind === "platform") && (
				<Row
					icon={<Zap className="w-4 h-4 text-primary" />}
					title={t`Unlock on open`}
					subtitle={t`Ask for Touch ID or Windows Hello as soon as Bramble opens.`}
				>
					<Toggle
						checked={prefs.biometricAutoPrompt}
						onChange={(next) => void update("biometricAutoPrompt", next)}
						label={t`Toggle unlock on open`}
					/>
				</Row>
			)}

			{/* The form in a dialog: a Esc or a click outside would leave a key mid-touch, so only its
			    own Cancel and close end it, and they also stop the key's request. */}
			<Modal
				open={adding && !canPlatformKeys}
				onClose={() => {}}
				dismissable={false}
				className="max-w-sm"
			>
				<div className="px-4.5 pt-4 pb-4.5">
					<SecurityKeyAddForm
						onDone={() => closeForm(true)}
						onCancel={() => closeForm(false)}
						replaces={replacing}
					/>
				</div>
			</Modal>

			<Modal open={adding && canPlatformKeys} onClose={closeAdd} className="max-w-sm">
				<div className="px-4.5 pt-4 pb-4.5 space-y-3">
					<ModalHeader title={<Trans>Add key</Trans>} onClose={closeAdd} disabled={busy !== null} />
					<TextField
						label={t`Name this key (optional)`}
						autoFocus
						startAdornment={<Tag className="w-4 h-4" />}
						value={label}
						onChange={(e) => setLabel(e.target.value)}
						disabled={busy !== null}
					/>
					{asks && <ReauthField reauth={reauth} disabled={busy !== null} />}
					{canSecurityKeys && (
						<p className="text-xs text-muted-foreground">
							<Trans>A security key needs two taps.</Trans>
						</p>
					)}
					{error && <p className="text-xs text-destructive">{error}</p>}
					<div className="flex flex-wrap items-center justify-end gap-2 pt-1">
						<Button
							variant="text"
							size="none"
							onClick={closeAdd}
							disabled={busy !== null}
							className="px-2 py-1 text-base"
						>
							<Trans>Cancel</Trans>
						</Button>
						{canSecurityKeys && (
							<Button
								variant="secondary"
								size="none"
								onClick={() => handleAdd("securityKey")}
								disabled={busy !== null || (asks && !reauth.ready)}
								className="px-4 py-1.5 text-sm font-semibold"
							>
								{busy === "securityKey" ? t`Tap your key…` : t`Security key`}
							</Button>
						)}
						<Button
							variant="primary"
							size="none"
							onClick={() => handleAdd("platform")}
							disabled={busy !== null || (asks && !reauth.ready)}
							className="px-4 py-1.5 text-sm font-semibold"
						>
							{busy === "platform" ? t`Confirm on your device…` : t`This device`}
						</Button>
					</div>
				</div>
			</Modal>

			{error && !adding && <p className="mt-2 text-xs text-destructive">{error}</p>}
		</>
	);
}
