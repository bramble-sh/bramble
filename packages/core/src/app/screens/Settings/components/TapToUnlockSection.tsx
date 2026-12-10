import { Trans, useLingui } from "@lingui/react/macro";
import { Fingerprint, KeyRound, LockIcon, Tag, Zap } from "lucide-react";
import { useCallback, useState } from "react";
import { SecurityKeyError } from "../../../../adapters/security-key";
import { useCan } from "../../../../context/PlatformContext";
import { usePrefs } from "../../../../hooks/usePrefs";
import { useVault } from "../../../../hooks/useVault";
import { useVaultRegistry } from "../../../../hooks/useVaultRegistry";
import { browserName } from "../../../../util/device-label";
import { ReauthFailedError } from "../../../../vault/reauth";
import { displayLabel } from "../../../../vault/vault-registry";
import type { WebauthnKeyKind } from "../../../../vault/webauthn-ceremony";
import { Button } from "../../../components/ui/button";
import { InlineConfirm } from "../../../components/ui/inline-confirm";
import { Modal, ModalHeader } from "../../../components/ui/modal";
import { PasswordField } from "../../../components/ui/password-field";
import { TextField } from "../../../components/ui/text-field";
import { Toggle } from "../../../components/ui/toggle";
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
 * A new key is a new way in, so adding one asks for the master password (a vault without one taps
 * a key it already has instead): a device left unlocked must not be enough to add a stranger's.
 */
export function TapToUnlockSection() {
	const { webauthnKeys, registerWebauthnKey, revokeWebauthnKey, hasPasswordSlot } = useVault();
	const canPlatformKeys = useCan("platformKeys");
	const canSecurityKeys = useCan("securityKeys");
	const { prefs, update } = usePrefs();
	const { vaults, activeId } = useVaultRegistry();
	const { t } = useLingui();
	const [adding, setAdding] = useState(false);
	const [label, setLabel] = useState("");
	const [master, setMaster] = useState("");
	const [masterError, setMasterError] = useState<string | null>(null);
	const [busy, setBusy] = useState<WebauthnKeyKind | null>(null);
	const [error, setError] = useState<string | null>(null);
	// The key being asked about: its "where it lives" note makes way for the buttons.
	const [removingId, setRemovingId] = useState<string | null>(null);

	const runRegister = useCallback(
		async (kind: WebauthnKeyKind, named: string) => {
			setError(null);
			setMasterError(null);
			setBusy(kind);
			try {
				await registerWebauthnKey(
					named,
					kind,
					hasPasswordSlot ? { password: master } : { webauthnKey: true },
				);
				setLabel("");
				setMaster("");
				setAdding(false);
			} catch (err) {
				if (err instanceof ReauthFailedError && hasPasswordSlot) {
					setMasterError(err.message);
					return;
				}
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
		[registerWebauthnKey, hasPasswordSlot, master],
	);

	// Resume a registration the popup could not host (Firefox); no-op everywhere else. The name
	// travels with it so the user does not retype what they already entered. The master password
	// does not travel, so the dialog opens again here to ask for it, and the key is added from there.
	const onResume = useCallback((intent: WebauthnHandoff) => {
		if (intent.webauthn !== "register") return;
		setAdding(true);
		setLabel(intent.label);
	}, []);
	const { mustHandOff, handOff } = useWebauthnHandoff(onResume);
	// Asked here only when this window adds the key itself: a handoff asks in the window it opens.
	const askMaster = hasPasswordSlot && !mustHandOff;

	const closeAdd = () => {
		if (busy !== null) return;
		setAdding(false);
		setLabel("");
		setMaster("");
		setMasterError(null);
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

	const handleRevoke = async (slotIdB64: string) => {
		setError(null);
		try {
			await revokeWebauthnKey(slotIdB64);
		} catch (err) {
			setError(String(err instanceof Error ? err.message : err));
		}
	};

	return (
		<>
			<Row
				icon={<Fingerprint className="w-4 h-4 text-primary" />}
				// The desktop app: its own Touch ID / Windows Hello row sits right below, so "Tap to
				// unlock" would read as that. Security keys are all this section holds there.
				title={canPlatformKeys ? t`Tap to unlock` : t`Security keys`}
				subtitle={
					!canPlatformKeys
						? t`Use a security key like a YubiKey instead of typing your master password.`
						: canSecurityKeys
							? t`Use Touch ID, Windows Hello or a security key like a YubiKey instead of typing your master password.`
							: t`Use Touch ID or Windows Hello instead of typing your master password.`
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
								    one registration covers every Mac; Windows Hello is bound to the machine. */}
								{k.kind === "platform" && removingId !== k.slotIdB64 && (
									<span className="text-muted-foreground shrink-0">
										{k.heldByBramble
											? t`in Bramble Desktop`
											: k.synced
												? t`all your devices`
												: t`this device only`}
									</span>
								)}
							</span>
							<InlineConfirm
								className="shrink-0"
								armed={removingId === k.slotIdB64}
								onArmedChange={(armed) => setRemovingId(armed ? k.slotIdB64 : null)}
								confirmLabel={<Trans>Remove</Trans>}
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
							{/* Added before keys had to use their PIN, and read without it since: a thief
							    holding the key needs no PIN. Adding it again asks for one. */}
							{k.kind === "securityKey" && k.uv === false && (
								<p className="basis-full text-muted-foreground">
									<Trans>PIN not used. Add this key again to use its PIN.</Trans>
								</p>
							)}
						</li>
					))}
				</ul>
			)}

			{/* The unlock screen's auto-prompt (#180), which only ever asks a key of this device's,
			    and never where the ceremony needs its own window. */}
			{!mustHandOff && webauthnKeys.some((k) => k.kind === "platform") && (
				<div className="mt-4">
					<Row
						icon={<Zap className="w-4 h-4 text-primary" />}
						title={t`Unlock on open`}
						subtitle={t`Ask for Touch ID or Windows Hello as soon as Bramble opens, with no tap.`}
					>
						<Toggle
							checked={prefs.biometricAutoPrompt}
							onChange={(next) => void update("biometricAutoPrompt", next)}
							label={t`Toggle unlock on open`}
						/>
					</Row>
				</div>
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
					<SecurityKeyAddForm onDone={() => setAdding(false)} onCancel={() => setAdding(false)} />
				</div>
			</Modal>

			<Modal open={adding && canPlatformKeys} onClose={closeAdd} className="max-w-sm">
				<div className="px-4.5 pt-4 pb-4.5 space-y-3">
					<ModalHeader
						title={<Trans>Tap to unlock</Trans>}
						onClose={closeAdd}
						disabled={busy !== null}
					/>
					<TextField
						label={t`Name this key (optional)`}
						autoFocus
						startAdornment={<Tag className="w-4 h-4" />}
						value={label}
						onChange={(e) => setLabel(e.target.value)}
						disabled={busy !== null}
					/>
					{askMaster && (
						<PasswordField
							label={t`Master password`}
							startAdornment={<LockIcon className="w-4 h-4" />}
							value={master}
							onChange={(e) => setMaster(e.target.value)}
							error={masterError ?? undefined}
							disabled={busy !== null}
						/>
					)}
					<p className="text-xs text-muted-foreground">
						{!hasPasswordSlot && !mustHandOff && (
							<>
								<Trans>You'll confirm it's you with one of your keys first.</Trans>{" "}
							</>
						)}
						{canSecurityKeys ? (
							<Trans>
								Registering with this device takes one tap. A security key takes two: one to create
								the key, then one to unlock its secret.
							</Trans>
						) : (
							<Trans>Registering with this device takes one tap.</Trans>
						)}
					</p>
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
								disabled={busy !== null || (askMaster && !master)}
								className="px-4 py-1.5 text-sm font-semibold"
							>
								{busy === "securityKey" ? t`Tap your key…` : t`Security key`}
							</Button>
						)}
						<Button
							variant="primary"
							size="none"
							onClick={() => handleAdd("platform")}
							disabled={busy !== null || (askMaster && !master)}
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
