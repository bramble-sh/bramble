import { Trans, useLingui } from "@lingui/react/macro";
import { useRouter } from "@tanstack/react-router";
import { ArrowLeft, Check, Copy, Dices, Eye, EyeOff } from "lucide-react";
import {
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { usePlatform } from "../../../context/PlatformContext";
import { usePrefs } from "../../../hooks/usePrefs";
import { type LoginEntry, type OpenedVersion, useVault } from "../../../hooks/useVault";
import { generate } from "../../../util/password-gen";
import { checkPasswordBreach } from "../../../util/pwned";
import { secureUrl } from "../../../util/url";
import { EntryTile } from "../../components/EntryTile";
import { OpenWebsiteLink } from "../../components/OpenWebsiteLink";
import { Button } from "../../components/ui/button";
import { ConfirmDialog } from "../../components/ui/confirm-dialog";
import { FieldAction } from "../../components/ui/field-action";
import { SelectField } from "../../components/ui/select-field";
import { TextField } from "../../components/ui/text-field";
import { onFormBack, PasswordFormContext } from "../../form-back";
import { usePopOut } from "../../hooks/usePopOut";
import { useRevealState } from "../../hooks/useRevealState";
import { useVaultHealth } from "../../hooks/useVaultHealth";
import { Medallion } from "./Medallion";

function PasswordField({
	value,
	onEdit,
	onGenerate,
	busy,
	onExpose,
}: {
	value: string;
	onEdit?: (value: string) => void;
	onGenerate?: () => void;
	busy?: boolean;
	onExpose?: () => void;
}) {
	const { t } = useLingui();
	const [shown, setShown] = useRevealState(false);
	const { clipboard } = usePlatform();
	const [feedback, setFeedback] = useState<"copied" | "failed">();
	const copy = async () => {
		onExpose?.();
		try {
			await clipboard.copy(value);
			setFeedback("copied");
		} catch {
			setFeedback("failed");
		}
	};
	useEffect(() => {
		if (!feedback) return;
		const timer = setTimeout(() => setFeedback(undefined), 1500);
		return () => clearTimeout(timer);
	}, [feedback]);
	const show = onEdit ? t`Show new password` : t`Show current password`;
	const hide = onEdit ? t`Hide new password` : t`Hide current password`;
	const copyLabel = onEdit ? t`Copy new password` : t`Copy current password`;
	return (
		<div className="text-left">
			<div className="flex items-center gap-1">
				<div className="flex-1 min-w-0">
					<TextField
						label={onEdit ? t`New password` : t`Current password`}
						type={shown ? "text" : "password"}
						readOnly={!onEdit || busy}
						autoComplete="off"
						autoCorrect="off"
						autoCapitalize="none"
						spellCheck={false}
						value={value}
						onCopy={onExpose}
						onCut={onExpose}
						// A masked input may swallow the copy event; the shortcut still means the proposal is leaving.
						onKeyDown={
							onExpose
								? (event) => {
										if (
											(event.metaKey || event.ctrlKey) &&
											["c", "x", "insert"].includes(event.key.toLowerCase())
										)
											onExpose();
									}
								: undefined
						}
						onChange={
							onEdit
								? (event) => {
										setFeedback(undefined);
										onEdit(event.currentTarget.value);
									}
								: undefined
						}
						endAdornment={
							<FieldAction
								aria-label={shown ? hide : show}
								title={shown ? hide : show}
								onClick={() => {
									if (!shown) onExpose?.();
									setShown(!shown);
								}}
							>
								{shown ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
							</FieldAction>
						}
					/>
				</div>
				{onGenerate && (
					<FieldAction
						className="p-2"
						disabled={busy}
						aria-label={t`Generate password`}
						title={t`Generate password`}
						onClick={() => {
							setFeedback(undefined);
							onGenerate();
						}}
					>
						<Dices className="size-4" />
					</FieldAction>
				)}
				<FieldAction
					className="p-2"
					disabled={!value}
					aria-label={copyLabel}
					title={copyLabel}
					onClick={copy}
				>
					{feedback === "copied" ? <Check className="size-4" /> : <Copy className="size-4" />}
				</FieldAction>
			</div>
			<span
				role="status"
				className={feedback === "failed" ? "text-xs text-destructive" : "sr-only"}
			>
				{feedback === "failed"
					? t`Could not copy. Select the password and copy it manually.`
					: feedback === "copied"
						? t`Copied`
						: null}
			</span>
		</div>
	);
}

// The proposal lives only in this form; memory history has no beforeunload or Back blocking.
function useLeaveWarning(dirty: boolean, saving: boolean, close: () => void) {
	const { history } = useRouter();
	const { registerDraftGetter } = usePopOut();
	const [warning, setWarning] = useState(false);
	const pending = useRef<((leave: boolean) => void) | null>(null);
	const ask = useCallback(
		(leave: (ok: boolean) => void) => {
			if (saving || pending.current) {
				leave(false);
				return;
			}
			if (!dirty) {
				leave(true);
				return;
			}
			pending.current = leave;
			setWarning(true);
		},
		[dirty, saving],
	);
	const answer = useCallback((ok: boolean) => {
		const resolve = pending.current;
		pending.current = null;
		setWarning(false);
		resolve?.(ok);
	}, []);
	const back = useCallback(() => {
		if (pending.current) answer(false);
		else
			ask((ok) => {
				if (ok) close();
			});
	}, [answer, ask, close]);
	useLayoutEffect(() => {
		// Decline another popup's attempt to reuse this window without ever exposing a draft.
		registerDraftGetter(() => undefined);
		return () => {
			registerDraftGetter(null);
			pending.current?.(false);
			pending.current = null;
		};
	}, [registerDraftGetter]);
	useLayoutEffect(() => onFormBack(history, back), [back, history]);
	useLayoutEffect(() => {
		if (!dirty) return;
		const unload = (e: BeforeUnloadEvent) => {
			e.preventDefault();
			e.returnValue = true;
		};
		window.addEventListener("beforeunload", unload);
		const remove = history.block({
			blockerFn: ({ currentLocation, nextLocation }) => {
				// Typing into the other pane changes the search, not the screen.
				if (nextLocation.pathname === currentLocation.pathname) return false;
				return new Promise<boolean>((resolve) => ask((leave) => resolve(!leave)));
			},
		});
		return () => {
			window.removeEventListener("beforeunload", unload);
			remove();
		};
	}, [history, dirty, ask]);
	return { back, warning, answer };
}

export type PasswordTask = {
	opened: OpenedVersion & { data: LoginEntry };
	initials?: string;
	site?: string;
};

export function PasswordChange({ task, close }: { task: PasswordTask; close: () => void }) {
	const { t } = useLingui();
	const { prefs, loaded } = usePrefs();
	const { changeLoginPassword } = useVault();
	const { dispatch } = useVaultHealth();
	const { opened } = task;
	const login = opened.data;
	const setChangingLogin = useContext(PasswordFormContext);
	useLayoutEffect(() => {
		setChangingLogin?.(login.id);
		return () => setChangingLogin?.(undefined);
	}, [login.id, setChangingLogin]);
	const sites = useMemo(
		() =>
			login.urls.flatMap((address, index) => {
				const site = secureUrl(address);
				return site ? [{ index, site }] : [];
			}),
		[login],
	);
	const [selected, setSelected] = useState(sites.length === 1 ? String(sites[0]!.index) : "");
	const site = sites.find((s) => String(s.index) === selected)?.site;
	const [confirmed, setConfirmed] = useState(false);
	const [dirty, setDirty] = useState(false);
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState<"generate" | "save">();
	const [error, setError] = useState<"generate" | "save" | "stale">();
	const { back, warning, answer } = useLeaveWarning(dirty || confirmed, busy === "save", close);
	const exposed = useCallback(() => setDirty(true), []);
	const started = useRef(false);
	const mounted = useRef(false);
	const focusTitle = useCallback(
		(node: HTMLHeadingElement | null) => node?.focus({ preventScroll: true }),
		[],
	);
	const regenerate = useCallback(async () => {
		setBusy("generate");
		setError(undefined);
		try {
			const next = await generate(prefs.generator);
			if (mounted.current) setPassword(next);
		} catch {
			if (mounted.current) setError("generate");
		} finally {
			if (mounted.current) setBusy(undefined);
		}
	}, [prefs.generator]);
	useLayoutEffect(() => {
		mounted.current = true;
		if (loaded && !started.current) {
			started.current = true;
			void regenerate();
		}
		return () => {
			mounted.current = false;
		};
	}, [loaded, regenerate]);
	if (!loaded) return null;
	const same = password === login.password;
	const save = async () => {
		if (!confirmed || !password || same || busy) return;
		setBusy("save");
		setError(undefined);
		try {
			const saved = await changeLoginPassword(
				opened,
				password,
				prefs.breachCheckEnabled ? checkPasswordBreach : undefined,
			);
			if (saved) dispatch({ type: "password-saved", id: login.id });
			if (!mounted.current) return;
			if (!saved) {
				setError("stale");
				return;
			}
			close();
		} catch {
			if (mounted.current) setError("save");
		} finally {
			if (mounted.current) setBusy(undefined);
		}
	};
	return (
		<main
			aria-label={t`Change password`}
			className="@container flex flex-1 min-w-0 w-full max-w-[502px] mx-auto flex-col min-h-0 [overflow-wrap:anywhere]"
			onKeyDown={(event) => {
				if (
					event.key === "Escape" &&
					!event.defaultPrevented &&
					!warning &&
					event.currentTarget.contains(event.target as Node)
				) {
					event.preventDefault();
					// The same Escape must not dismiss the dialog it just opened.
					event.stopPropagation();
					back();
				}
			}}
		>
			<div className="px-4 pt-3 @[421px]:px-6 @[421px]:pt-5 shrink-0">
				<Button
					variant="text"
					size="none"
					className="text-sm py-1"
					disabled={busy === "save"}
					onClick={back}
				>
					<ArrowLeft className="size-4" />
					{confirmed ? <Trans>Not now</Trans> : <Trans>Back</Trans>}
				</Button>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto px-4 @[421px]:px-6 py-2 max-[659px]:pb-[min(50dvh,240px)] max-[659px]:scroll-pb-[min(50dvh,240px)]">
				<div className="mx-auto text-center">
					<Medallion>
						<EntryTile
							name={login.name}
							icon={login.icon}
							site={task.site}
							className="relative grid place-items-center size-[60%] rounded-full font-heading text-xl [&.entry-icon]:bg-transparent! [&.entry-icon]:text-tint-ink!"
						>
							{task.initials}
						</EntryTile>
					</Medallion>
					<h2
						ref={focusTitle}
						key={confirmed ? "confirm" : "proposal"}
						className="font-heading text-2xl mt-2 outline-none"
						tabIndex={-1}
					>
						{confirmed ? <Trans>Update saved password?</Trans> : <Trans>Change password</Trans>}
					</h2>
					<p className="text-sm text-muted-foreground mt-1">
						{login.name}
						{login.username && (
							<>
								{" "}
								· <bdi>{login.username}</bdi>
							</>
						)}
					</p>
					<div className="mt-4 space-y-3 text-left">
						{!confirmed && sites.length > 1 && (
							<SelectField
								label={t`Website`}
								value={selected}
								onChange={(event) => setSelected(event.currentTarget.value)}
							>
								<option value="" disabled>{t`Choose a secure website`}</option>
								{sites.map(({ site, index }) => (
									<option key={index} value={index}>
										{t`Website ${index + 1}`} · {site.host}
									</option>
								))}
							</SelectField>
						)}
						{site && (confirmed || sites.length === 1) && (
							<p className="text-center text-sm">
								<bdi>{site.origin}</bdi>
							</p>
						)}
						{!confirmed && <PasswordField value={login.password} />}
						<PasswordField
							value={password}
							onEdit={(value) => {
								setPassword(value);
								setDirty(true);
								setError(undefined);
							}}
							onExpose={exposed}
							onGenerate={confirmed ? undefined : regenerate}
							busy={!!busy}
						/>
					</div>
					<p className="text-sm mt-3 text-muted-foreground">
						{confirmed ? (
							<Trans>Check that this is the password you used before saving it to Bramble.</Trans>
						) : sites.length ? (
							<Trans>
								Use this password on the website. If the site rejects it, edit it here or generate
								another.
							</Trans>
						) : (
							<Trans>
								No secure website saved. Change your password in the app or on a trusted HTTPS
								website.
							</Trans>
						)}
					</p>
				</div>
			</div>
			<div className="shrink-0 max-h-[48%] overflow-y-auto px-4 @[421px]:px-6 pt-2 pb-4">
				{error && (
					<p role="alert" className="mb-2 text-sm text-destructive">
						{error === "generate"
							? t`Could not generate a password. Try again or enter one.`
							: error === "save"
								? t`Could not save the password. Keep this window open and try again.`
								: t`This login changed or is unavailable. Copy your new password and check the login before editing it.`}
					</p>
				)}
				{confirmed && same && (
					<p role="status" className="mb-2 text-sm text-muted-foreground">
						<Trans>This is the current password. Enter the new one.</Trans>
					</p>
				)}
				{!confirmed &&
					sites.length > 0 &&
					(prefs.autoLockMinutes !== 0 || prefs.lockOnScreenLock) && (
						<p className="mb-2 text-sm text-muted-foreground">
							<Trans>
								Bramble may lock while you're on the website and won't keep your new password, so
								copy it first.
							</Trans>
						</p>
					)}
				<div className="flex gap-2 text-large:flex-col-reverse">
					{confirmed ? (
						<Button
							variant="primary"
							className="flex-1 min-h-12 px-2 rounded-full"
							disabled={!password || same || !!busy}
							onClick={save}
						>
							{!busy && <Check className="size-4" />}
							{busy === "save" ? <Trans>Saving…</Trans> : <Trans>Update login</Trans>}
						</Button>
					) : (
						<>
							<Button
								variant={sites.length ? "secondary" : "primary"}
								className="flex-1 min-w-0 min-h-12 px-2 rounded-full"
								disabled={!!busy || !password || (!site && sites.length > 1)}
								onClick={() => {
									setConfirmed(true);
									setError(undefined);
								}}
							>
								<Trans>I changed it</Trans>
							</Button>
							{site ? (
								<OpenWebsiteLink href={site.href} withLabel onOpen={exposed} />
							) : (
								sites.length > 1 && (
									<Button
										variant="primary"
										className="flex-1 min-w-0 min-h-12 px-2 rounded-full"
										disabled
									>
										<Trans>Open website</Trans>
									</Button>
								)
							)}
						</>
					)}
				</div>
			</div>
			<ConfirmDialog
				open={warning}
				onClose={() => answer(false)}
				title={t`Leave without saving?`}
				confirmLabel={t`Leave without saving`}
				busyLabel={t`Leaving…`}
				destructive
				onConfirm={async () => answer(true)}
			>
				<p className="text-sm">
					<Trans>
						If you changed your password on the website, Bramble may still have the old one. Leaving
						discards your new password.
					</Trans>
				</p>
			</ConfirmDialog>
		</main>
	);
}
