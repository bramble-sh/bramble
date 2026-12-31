import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { DesktopLinkAdapter, DesktopPickSession } from "../../adapters/desktop-link";
import type { LocalRequest, LocalStatus } from "../../adapters/local-unlock";
import { usePlatform } from "../../context/PlatformContext";
import { useFlag } from "../../hooks/useFlag";
import { useWeakPassword } from "../../hooks/usePasswordStrength";
import { useVaultActions } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { displayLabel } from "../../vault/vault-registry";
import { leaveVault } from "../entry-save";
import { Row } from "../screens/Settings/components/primitives";
import { BiometryIcon } from "./BiometryIcon";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { DropdownMenuItem } from "./ui/dropdown-menu";
import { Modal, ModalHeader } from "./ui/modal";
import { PasswordField } from "./ui/password-field";
import { PasswordStrengthMeter } from "./ui/password-strength-meter";
import { useToast } from "./ui/toast";
import { WeakPasswordNotice } from "./ui/weak-password-notice";

function UnlockLabel({ all, method }: { all: boolean; method?: string }) {
	if (method)
		return all ? (
			<Trans>Unlock all vaults with {method}</Trans>
		) : (
			<Trans>Unlock selected vaults with {method}</Trans>
		);
	return all ? (
		<Trans>Unlock all vaults with common password</Trans>
	) : (
		<Trans>Unlock selected vaults with common password</Trans>
	);
}

/** A linked browser can ask the main window to unlock. Keep the current editor in place. */
export function BrowserUnlock({ locked }: { locked: boolean }) {
	const { localUnlock } = usePlatform();
	const { showVault } = useVaultActions();
	const [request, setRequest] = useState<LocalRequest | null>(null);
	const enabled = useFlag("severalVaults");
	useEffect(() => {
		if (enabled) return localUnlock?.onRequest(setRequest);
		setRequest(null);
	}, [enabled, localUnlock]);
	if (!request) return null;
	return (
		<CommonPassword
			key={request.token}
			onOpen={locked ? showVault : async () => {}}
			request={request}
			dismiss={() => setRequest(null)}
		/>
	);
}

/** Linking a browser and approving it for fills from the group are separate steps. */
function useBrowserApproval(link: DesktopLinkAdapter) {
	const [state, setState] = useState<"hidden" | "permission" | "offline" | "setup" | "approved">(
		"hidden",
	);
	const generation = useRef(0);
	const refresh = useCallback(async () => {
		if (!link?.canPick) return;
		const id = ++generation.current;
		try {
			const { paired, permitted } = await link.status();
			if (id !== generation.current) return;
			if (!paired) return setState("hidden");
			if (permitted === false) return setState("permission");
			const approved = await link.canPick();
			if (id === generation.current) setState(approved ? "approved" : "setup");
		} catch {
			if (id === generation.current) setState("offline");
		}
	}, [link]);
	useEffect(() => {
		if (!link?.canPick) {
			setState("hidden");
			return;
		}
		void refresh();
		// The user may have just approved this profile in the desktop app.
		window.addEventListener("focus", refresh);
		return () => {
			generation.current++;
			window.removeEventListener("focus", refresh);
		};
	}, [link, refresh]);
	return { state, refresh };
}

function BrowserApproval({ link }: { link: DesktopLinkAdapter }) {
	const { t } = useLingui();
	const { state, refresh } = useBrowserApproval(link);
	if (state === "hidden") return null;
	const instructions = t`In the desktop app, go to Settings › Security › Common password to select vaults and approve this browser.`;
	const subtitle = {
		permission: t`The desktop app is still linked, but this browser's permission to talk to it was turned off.`,
		offline: t`Could not reach the desktop app.`,
		setup: instructions,
		approved: t`This browser is approved. Choose “Fill from desktop” on a sign-in page.`,
	}[state];
	return (
		<Row title={t`Common password`} subtitle={subtitle}>
			{state === "offline" && (
				<Button variant="secondary" size="sm" onClick={() => void refresh()}>
					<Trans>Try again</Trans>
				</Button>
			)}
		</Row>
	);
}

interface CommonPasswordProps {
	onOpen?: (id: string) => Promise<void>;
	request?: LocalRequest;
	dismiss?: () => void;
}

export function CommonPassword(props: CommonPasswordProps) {
	const { localUnlock, desktopLink } = usePlatform();
	const enabled = useFlag("severalVaults");
	const { activeId } = useVaultRegistry();
	if (!enabled) return null;
	if (localUnlock) return <DesktopPassword {...props} />;
	return !props.onOpen && desktopLink?.canPick ? (
		<BrowserApproval key={activeId} link={desktopLink} />
	) : null;
}

/** One dialog for Security, the picker and a locked vault. Only the desktop takes a password. */
function DesktopPassword({ onOpen, request, dismiss }: CommonPasswordProps) {
	const { localUnlock } = usePlatform();
	const { show } = useToast();
	const { activeId, vaults } = useVaultRegistry();
	const { t } = useLingui();
	const [status, setStatus] = useState<LocalStatus>();
	const [open, setOpen] = useState(!!request);
	const [forget, setForget] = useState(false);
	const [ids, setIds] = useState<string[]>([]);
	const [peers, setPeers] = useState<string[]>([]);
	const [editors, setEditors] = useState<string[]>([]);
	const [keep, setKeep] = useState(false);
	const [quick, setQuick] = useState(false);
	const [password, setPassword] = useState("");
	const weak = useWeakPassword(onOpen ? "" : password);
	const [accepted, setAccepted] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	useEffect(() => {
		if (!localUnlock) return;
		let live = true;
		void localUnlock
			.status()
			.then((value) => {
				if (!live) return;
				setStatus(value);
				if (request) {
					setIds(request.ids);
					setKeep(value.options.untilQuit);
				}
			})
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [localUnlock, request]);
	if (!localUnlock || !status || (onOpen && !status.ids.length)) return null;
	const enrolled = status.ids.length > 0;
	const method = status.biometry
		? {
				windowsHello: t`Windows Hello`,
				touchId: t`Touch ID`,
				appleWatch: t`Apple Watch`,
				touchIdOrWatch: t`Touch ID or Apple Watch`,
			}[status.biometry]
		: undefined;
	const offerQuick = onOpen && !request?.confirm && status.quick && method;
	const title = request?.edit
		? t`Unlock browser vaults`
		: onOpen
			? t`Unlock on this computer`
			: t`Common password`;
	const start = () => {
		setEditors(status.options.editors ?? []);
		setAccepted(false);
		setIds(status.ids);
		setPeers(
			status.options.browsers.filter((key) => status.browsers.some((b) => b.publicKey === key)),
		);
		setKeep(status.options.untilQuit);
		setQuick(!!method && status.quick);
		setError("");
		setForget(false);
		setOpen(true);
		if (offerQuick) void save(new FormData(), true);
	};
	const close = () => {
		if (busy || request) void localUnlock.cancel();
		dismiss?.();
		setPassword("");
		setOpen(false);
	};
	const toggle = (list: string[], id: string) =>
		list.includes(id) ? list.filter((v) => v !== id) : [...list, id];
	const names = vaults.map((v, i) => ({ id: v.id, name: displayLabel(v, i) }));
	const save = async (data: FormData, prompt = false) => {
		if (busy || (prompt && !offerQuick)) return;
		const field = (name: string) => String(data.get(name) ?? "");
		if (!onOpen && !forget) {
			if ([...password.trim()].length < 12)
				return setError(t`Use at least 12 characters for the common password.`);
			if (password !== field("confirm")) return setError(t`Passwords don't match`);
		}
		setError("");
		setBusy(true);
		try {
			if (forget) {
				await localUnlock.reset();
			} else if (onOpen) {
				const ready = await localUnlock.open(
					prompt ? "" : password,
					activeId ?? null,
					request?.token,
					prompt,
				);
				const total = request?.ids.length ?? status.ids.length;
				const count = ready.length;
				show({
					message:
						count === total
							? t`${count} of ${total} unlocked`
							: t`${count} of ${total} unlocked. Use the other vaults' master passwords to open them.`,
					variant: count === total ? "success" : "info",
				});
				if (!activeId || !ready.includes(activeId)) await onOpen(ready[0]!);
				if (request?.host) await localUnlock.continueFill(request.token);
				dismiss?.();
			} else {
				await localUnlock.enroll(
					ids.map((id) => ({ id, password: field(id) })),
					password,
					field("previous"),
					{
						anchor: activeId ?? "",
						browsers: peers.filter((key) =>
							status.browsers.some((b) => b.publicKey === key && ids.includes(b.vaultId)),
						),
						editors: editors.filter(
							(key) =>
								peers.includes(key) &&
								status.browsers.some((b) => b.publicKey === key && ids.includes(b.vaultId)),
						),
						untilQuit: keep,
					},
					quick,
				);
				setStatus(await localUnlock.status());
				show({
					message: t`Common password saved. Use it the next time you unlock.`,
					variant: "success",
				});
			}
			setOpen(false);
			setPassword("");
		} catch (e) {
			switch (String(e)) {
				case "wrongMaster":
					setError(t`Check the master password for each selected vault.`);
					break;
				case "wrongPassword":
					setError(t`Incorrect common password.`);
					break;
				case "deviceUnavailable":
					setError(
						status.platform === "linux"
							? t`Check that your keyring is unlocked and this computer supports TPM 2.0 and systemd credentials. You can still use each vault's master password.`
							: t`Device protection is unavailable. You can still use each vault's master password.`,
					);
					break;
				case "promptCancelled":
					// Keep the password field available without starting another prompt.
					break;
				case "promptFailed":
					setError(
						onOpen
							? t`Couldn't verify your identity. Use the common password or try again.`
							: t`Couldn't set up quick unlock. Try again or save with the common password alone.`,
					);
					break;
				case "unsupportedVault":
					setError(t`Choose vaults with a master password and no second factor.`);
					break;
				case "cancelled":
					if (request) {
						setPassword("");
						dismiss?.();
					}
					break;
				default:
					setError(
						t`A vault or browser link changed. Open each vault individually and set up the common password again.`,
					);
			}
		} finally {
			setBusy(false);
		}
	};
	const allEnrolled =
		status.ids.length === vaults.length && vaults.every(({ id }) => status.ids.includes(id));
	const action = (
		<Button
			variant="secondary"
			fullWidth={!!onOpen}
			className={onOpen ? "text-balance wrap-anywhere" : undefined}
			onClick={start}
		>
			{onOpen ? (
				<UnlockLabel all={allEnrolled} method={offerQuick ? method : undefined} />
			) : enrolled ? (
				t`Manage`
			) : (
				t`Set up`
			)}
		</Button>
	);
	return (
		<>
			{request ? null : onOpen ? (
				action
			) : (
				<Row
					title={title}
					subtitle={
						enrolled
							? t`Unlock the selected vaults together on this computer.`
							: t`Unlock several vaults at once. Each keeps its own master password.`
					}
				>
					{action}
				</Row>
			)}
			<Modal open={open} onClose={close} className="space-y-4 p-5">
				<ModalHeader title={title} onClose={close} />
				{request?.edit && (
					<p className="text-sm">
						<Trans>
							Allow this browser ({request.browser}) to view, add and edit entries in these vaults
							until you lock the browser or desktop?
						</Trans>
					</p>
				)}
				{request?.host && (
					<p className="text-sm break-all" dir="ltr">
						{request.host}
					</p>
				)}
				<form
					className="space-y-4"
					onSubmit={(e) => {
						e.preventDefault();
						void save(new FormData(e.currentTarget));
					}}
				>
					{forget ? (
						<p className="text-sm">
							<Trans>
								This removes the common password and browser approvals on this computer and locks
								all vaults. Your vaults and their master passwords stay the same.
							</Trans>
						</p>
					) : onOpen ? (
						<>
							<p className="text-xs text-muted-foreground">
								{names
									.filter((v) => ids.includes(v.id))
									.map((v) => v.name)
									.join(", ")}
							</p>
							{offerQuick && status.biometry && (
								<Button
									type="button"
									fullWidth
									disabled={busy}
									className="text-balance wrap-anywhere"
									onClick={() => void save(new FormData(), true)}
								>
									<BiometryIcon type={status.biometry} className="w-4 h-4" />
									<UnlockLabel all={!request && allEnrolled} method={method} />
								</Button>
							)}
							{!request?.confirm && (
								<PasswordField
									autoFocus={!offerQuick}
									disabled={busy}
									required
									label={t`Common password`}
									value={password}
									onChange={(e) => setPassword(e.target.value)}
								/>
							)}
							{keep && (
								<p className="text-xs text-muted-foreground">
									<Trans>
										Idle timers are off until you lock the vaults or quit Bramble. Screen lock
										settings still apply.
									</Trans>
								</p>
							)}
						</>
					) : (
						<>
							<p className="text-xs text-muted-foreground">
								<Trans>
									Anyone who knows this password can open all selected vaults from your account on
									this computer. Vaults with a second factor must be unlocked separately.
								</Trans>
							</p>
							<fieldset disabled={busy} className="space-y-3">
								<Checkbox
									checked={ids.length === vaults.length}
									onChange={(next) => setIds(next ? vaults.map((v) => v.id) : [])}
								>
									<Trans>Select all</Trans>
								</Checkbox>
								{names.map(({ id, name }) => (
									<div key={id} className="space-y-2">
										<Checkbox checked={ids.includes(id)} onChange={() => setIds(toggle(ids, id))}>
											{name}
										</Checkbox>
										{ids.includes(id) && (
											<PasswordField name={id} required label={t`Master password for ${name}`} />
										)}
									</div>
								))}
								{enrolled && (
									<PasswordField required name="previous" label={t`Current common password`} />
								)}
								<div>
									<PasswordField
										required
										label={enrolled ? t`New common password` : title}
										value={password}
										onChange={(e) => {
											setAccepted(false);
											setPassword(e.target.value);
										}}
									/>
									<PasswordStrengthMeter value={password} />
									{weak && (
										<WeakPasswordNotice
											message={t`This password is weak. It protects all selected vaults.`}
											accepted={accepted}
											onAccept={setAccepted}
										/>
									)}
								</div>
								<PasswordField name="confirm" required label={t`Confirm common password`} />
								{method && (
									<Checkbox checked={quick} onChange={setQuick}>
										<Trans>Also unlock selected vaults with {method}</Trans>
									</Checkbox>
								)}
								<Checkbox checked={keep} onChange={setKeep}>
									<Trans>Keep unlocked until Bramble quits</Trans>
								</Checkbox>
								<p className="text-xs text-muted-foreground">
									<Trans>
										This skips the selected vaults' idle timers. Screen lock settings and Lock all
										vaults still apply.
									</Trans>
								</p>
								{status.browsers.some((b) => ids.includes(b.vaultId)) && (
									<>
										<p className="text-xs">
											<Trans>Choose which linked browsers can request a fill for each vault.</Trans>
										</p>
										{status.browsers
											.filter((b) => ids.includes(b.vaultId))
											.map(({ publicKey, label, vaultId }) => (
												<div key={publicKey} className="space-y-2">
													<Checkbox
														checked={peers.includes(publicKey)}
														onChange={() => {
															setPeers(toggle(peers, publicKey));
															setEditors(editors.filter((key) => key !== publicKey));
														}}
													>
														{names.find((v) => v.id === vaultId)?.name} · {label} (
														{publicKey.slice(0, 8)})
													</Checkbox>
													{peers.includes(publicKey) && (
														<div className="ps-6">
															<Checkbox
																checked={editors.includes(publicKey)}
																onChange={() => setEditors(toggle(editors, publicKey))}
															>
																<Trans>
																	Allow this browser to view, add and edit entries, including
																	passwords, while these vaults are unlocked.
																</Trans>
															</Checkbox>
														</div>
													)}
												</div>
											))}
									</>
								)}
							</fieldset>
						</>
					)}
					{error && (
						<p role="alert" className="text-xs text-destructive">
							{error}
						</p>
					)}
					<Button
						fullWidth
						type="submit"
						disabled={busy || (!forget && (!ids.length || (weak && !accepted)))}
						variant={forget ? "destructive" : offerQuick ? "secondary" : "primary"}
					>
						{busy
							? onOpen
								? t`Unlocking…`
								: t`Saving…`
							: forget
								? t`Remove common password`
								: onOpen
									? request?.confirm
										? t`Approve`
										: t`Unlock selected vaults`
									: t`Save common password`}
					</Button>
					{enrolled && !forget && !onOpen && (
						<Button
							variant="link"
							disabled={busy}
							onClick={() => {
								setForget(true);
								setError("");
								setPassword("");
							}}
						>
							<Trans>Remove common password</Trans>
						</Button>
					)}
				</form>
			</Modal>
		</>
	);
}

/** Only the visible browser view follows the desktop. Every fill checks the live session again. */
export function useDesktopSession(available = true) {
	const { desktopLink } = usePlatform();
	const { activeId } = useVaultRegistry();
	const enabled = useFlag("severalVaults");
	const link = enabled && available && desktopLink?.pickLogin ? desktopLink : undefined;
	const [session, setSession] = useState<{
		link: DesktopLinkAdapter;
		id: typeof activeId;
		state: DesktopPickSession;
	}>();
	const [locking, setLocking] = useState(false);
	useEffect(() => {
		if (!link?.pickSession || locking) {
			setSession(undefined);
			return;
		}
		let generation = 0;
		let timer: ReturnType<typeof setTimeout>;
		const refresh = async () => {
			clearTimeout(timer);
			const attempt = ++generation;
			if (document.hidden) {
				setSession((last) =>
					last?.state === "open" || last?.state.startsWith("manage:")
						? { ...last, state: "approved" }
						: last,
				);
				return;
			}
			// Drop rendered entries if the desktop stops answering a session check.
			timer = setTimeout(() => {
				if (generation === attempt) setSession(undefined);
			}, 2500);
			const state = await link.pickSession!().catch(() => "unavailable" as const);
			if (generation !== attempt) return;
			clearTimeout(timer);
			setSession((last) =>
				last?.link === link && last.id === activeId && last.state === state
					? last
					: { link, id: activeId, state },
			);
			if (state !== "unavailable") {
				timer = setTimeout(refresh, 1000);
			} else {
				// The desktop can start after this view opens. Only retry for a linked browser.
				const status = await link.status().catch(() => null);
				if (generation === attempt && status?.paired && status.permitted !== false) {
					timer = setTimeout(refresh, 4000);
				}
			}
		};
		void refresh();
		window.addEventListener("focus", refresh);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			generation++;
			clearTimeout(timer);
			window.removeEventListener("focus", refresh);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [link, activeId, locking]);
	const state =
		!link?.pickSession || locking
			? "unavailable"
			: session?.link === link && session.id === activeId
				? session.state
				: "checking";
	const grant = state.startsWith("manage:") && link?.entries ? state : undefined;
	return { state: grant ? "open" : state, grant, setLocking };
}

/** The extension asks the desktop to unlock or pick a login. The password stays there. */
export function DesktopActions({
	session,
	menu = false,
	compact = false,
}: {
	session: ReturnType<typeof useDesktopSession>;
	menu?: boolean;
	compact?: boolean;
}) {
	const { desktopLink } = usePlatform();
	const { lock } = useVaultActions();
	const { t } = useLingui();
	const { show } = useToast();
	const { state, setLocking } = session;
	const hintId = useId();
	const [asking, setAsking] = useState(false);
	if (state === "unavailable" || state === "checking" || !desktopLink?.pickLogin) return null;
	const quick = state === "quickAll" || state === "quickSelected";
	const canUnlock =
		desktopLink.unlockGroup &&
		(quick || state === "unlockAll" || state === "unlockSelected" || state === "confirm");
	const unlockLabel =
		state === "confirm" ? (
			t`Unlock browser vaults`
		) : quick ? (
			state === "quickAll" ? (
				t`Unlock all vaults on desktop`
			) : (
				t`Unlock selected vaults on desktop`
			)
		) : (
			<UnlockLabel all={state === "unlockAll"} />
		);
	const unavailable = () =>
		show({
			variant: "error",
			message: t`Open Bramble on this computer and approve this browser under Security › Common password.`,
		});
	const unlock = async () => {
		if (!canUnlock || asking) return;
		setAsking(true);
		try {
			if (!(await desktopLink.unlockGroup?.())) unavailable();
		} catch {
			unavailable();
		} finally {
			setAsking(false);
		}
	};
	const pick = () =>
		void desktopLink.pickLogin!()
			.then((accepted) => {
				if (!accepted)
					show({ variant: "info", message: t`Open an HTTPS sign-in page to fill from desktop.` });
			})
			.catch(unavailable);
	const label = t`Fill from desktop`;
	const lockBrowser = async () => {
		setLocking(true);
		try {
			const [desktop, browser] = await Promise.all([
				desktopLink.lockGroup?.().catch(() => false),
				leaveVault(lock).catch(() => false),
			]);
			if (!desktop) show({ message: t`Could not reach the desktop app.`, variant: "error" });
			if (!browser) {
				show({ message: t`Could not lock the browser vaults. Try again.`, variant: "error" });
			}
			if (desktop && browser) show({ message: t`Locked`, variant: "success" });
		} finally {
			setLocking(false);
		}
	};
	if (compact)
		return (
			<div className="flex items-center justify-between flex-wrap gap-1">
				<Button size="sm" variant="secondary" onClick={pick}>
					{label}
				</Button>
				<Button size="sm" variant="ghost" onClick={() => void lockBrowser()}>
					{t`Lock browser vaults`}
				</Button>
			</div>
		);
	return menu ? (
		<>
			{canUnlock && (
				<DropdownMenuItem disabled={asking} onSelect={() => void unlock()}>
					{unlockLabel}
				</DropdownMenuItem>
			)}
			<DropdownMenuItem onSelect={pick}>{label}</DropdownMenuItem>
			{state === "open" && (
				<DropdownMenuItem
					onSelect={() => void lockBrowser()}
				>{t`Lock browser vaults`}</DropdownMenuItem>
			)}
		</>
	) : (
		<div className="space-y-2 mb-3">
			{canUnlock && (
				<div className="space-y-1">
					<Button
						variant="secondary"
						fullWidth
						className="text-balance wrap-anywhere"
						aria-describedby={hintId}
						disabled={asking}
						onClick={() => void unlock()}
					>
						{unlockLabel}
					</Button>
					<p id={hintId} className="text-center text-xs text-muted-foreground text-balance">
						{state === "confirm" ? (
							<Trans>Approve access in the desktop app.</Trans>
						) : quick ? (
							<Trans>Choose how to unlock in the desktop app.</Trans>
						) : (
							<Trans>Enter the common password in the desktop app.</Trans>
						)}
					</p>
				</div>
			)}
			<Button variant={state === "open" ? "primary" : "secondary"} fullWidth onClick={pick}>
				{label}
			</Button>
			{state === "open" && (
				<Button variant="link" fullWidth onClick={() => void lockBrowser()}>
					{t`Lock browser vaults`}
				</Button>
			)}
		</div>
	);
}
