// The hosted mailbox's account on the Mailbox card (docs/mailbox-service.md, "Buying from the
// apps"): signing in with a number, its paid time and storage, and where to get a number and add
// time: the website everywhere but iOS, which subscribes through the App Store instead and links to
// no website (docs/mailbox-app-store.md).

import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { ExternalLink } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useCan, usePlatform } from "../../../../context/PlatformContext";
import { usePrefs } from "../../../../hooks/usePrefs";
import type { AccountRecord } from "../../../../sync/mailbox";
import { accountPageUrl, parseAccountNumber } from "../../../../sync/mailbox/protocol";
import { formatStorage } from "../../../../util/storage-size";
import { Button, buttonClasses } from "../../../components/ui/button";
import { Notice } from "../../../components/ui/notice";
import { TextField } from "../../../components/ui/text-field";
import { useAppStorePlans } from "../../../hooks/useAppStore";
import { useAccountFor } from "../../../hooks/useMailboxStatus";
import { EXPIRY_NOTICE_DAYS, paidDate } from "../../../mailbox-expiry";
import { AppStorePlans, AppStoreRenewal, DeleteAccount, RestorePurchase } from "./MailboxAppStore";

const DAY_MS = 86_400_000;

const external = { target: "_blank", rel: "noreferrer noopener" } as const;

function NumberForm({
	submitLabel,
	onSave,
	disabled,
}: {
	submitLabel: ReactNode;
	onSave(number: string): void;
	disabled?: boolean;
}) {
	const { t } = useLingui();
	const [value, setValue] = useState("");
	const [bad, setBad] = useState(false);
	const submit = () => {
		const parsed = parseAccountNumber(value);
		setBad(!parsed);
		if (parsed) onSave(parsed);
	};
	return (
		<form
			className="flex items-start gap-2"
			onSubmit={(e) => {
				e.preventDefault();
				submit();
			}}
		>
			<div className="min-w-0 flex-1">
				<TextField
					label={t`Account number`}
					value={value}
					inputMode="numeric"
					autoComplete="off"
					onChange={(e) => setValue(e.target.value)}
					error={bad ? <Trans>An account number is 25 digits</Trans> : undefined}
					disabled={disabled}
				/>
			</div>
			<Button type="submit" variant="primary" className="h-11 shrink-0" disabled={disabled}>
				{submitLabel}
			</Button>
		</form>
	);
}

function Step({ n, children }: { n: number; children: ReactNode }) {
	return (
		<li className="flex gap-3 py-3.5">
			<span
				aria-hidden
				className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border text-xs font-semibold text-muted-foreground"
			>
				{n}
			</span>
			<div className="min-w-0 flex-1">{children}</div>
		</li>
	);
}

/**
 * Bramble's mailbox, before the group uses it: get an account number, then sign in with it. iOS
 * shows only the sign-in. Disabled, with `disabledReason` under it, while there's no group to sign
 * in for.
 */
export function HostedSignIn({ disabledReason }: { disabledReason?: ReactNode }) {
	const { prefs, update } = usePrefs();
	const purchase = useCan("mailboxPurchase");
	const plans = useAppStorePlans();
	const appStore = !!plans && plans.length > 0;
	const signIn = async (number: string) => {
		await update("mailboxAccount", number);
		await update("mailbox", { kind: "hosted" });
	};
	const form = (
		<NumberForm
			submitLabel={<Trans>Sign in</Trans>}
			onSave={(n) => void signIn(n)}
			disabled={!!disabledReason}
		/>
	);
	// Subscribed on a device in no group yet: the mailbox waits for one.
	if (appStore && disabledReason && prefs.mailbox?.kind === "hosted" && prefs.mailboxAccount)
		return (
			<div className="space-y-2">
				<p className="text-sm">
					<Trans>Subscribed. The mailbox turns on once you add another device.</Trans>
				</p>
				<p className="text-xs text-muted-foreground">{disabledReason}</p>
			</div>
		);
	if (plans && appStore)
		return (
			<div className="space-y-4">
				<AppStorePlans plans={plans} />
				<div className="space-y-2">
					<p className="text-sm font-semibold">
						<Trans>Already have an account number?</Trans>
					</p>
					{form}
					{disabledReason && <p className="text-xs text-muted-foreground">{disabledReason}</p>}
				</div>
				<RestorePurchase />
			</div>
		);
	return (
		<div className="space-y-2">
			{purchase ? (
				<ol className="divide-y divide-border">
					<Step n={1}>
						<div className="flex items-center gap-3">
							<div className="min-w-0 flex-1">
								<p className="text-sm font-semibold">
									<Trans>Get an account number</Trans>
								</p>
								<p className="text-xs text-muted-foreground leading-snug">
									<Trans>$2 a month. No email or name, just a number.</Trans>
								</p>
							</div>
							<a
								href={accountPageUrl()}
								{...external}
								className={buttonClasses({ variant: "secondary", size: "sm" })}
							>
								<Trans>Get one</Trans>
								<ExternalLink aria-hidden className="size-3.5" />
							</a>
						</div>
					</Step>
					<Step n={2}>
						<p className="mb-2 text-sm font-semibold">
							<Trans>Sign in with it</Trans>
						</p>
						{form}
					</Step>
				</ol>
			) : (
				form
			)}
			{disabledReason ? (
				<p className="text-xs text-muted-foreground">{disabledReason}</p>
			) : (
				<p className="text-xs text-muted-foreground">
					<Trans>Already using it on your other devices?</Trans>{" "}
					<button
						type="button"
						onClick={() => void update("mailbox", { kind: "hosted" })}
						className="text-xs font-medium text-tint-ink hover:underline underline-offset-2"
					>
						<Trans>Turn it on here</Trans>
					</button>
				</p>
			)}
		</div>
	);
}

function PaidLines({
	record,
	action,
}: {
	record: Exclude<AccountRecord, { unknown: true }>;
	action?: ReactNode;
}) {
	const locale = i18n.locale || "en";
	const date = paidDate(record.paidThrough, locale);
	const used = formatStorage(record.usedBytes, locale);
	const quota = formatStorage(record.quotaBytes, locale);
	const left = record.paidThrough - Date.now();
	const ending = !record.frozen && left > 0 && left <= EXPIRY_NOTICE_DAYS * DAY_MS;
	let paid: ReactNode;
	if (record.frozen) paid = <Trans>Posting is paused for this account</Trans>;
	else if (record.paidThrough === 0) paid = <Trans>Not active yet</Trans>;
	else if (left <= 0) paid = <Trans>Ended {date}</Trans>;
	else if (ending)
		paid = (
			<span className="text-warning">
				<Trans>Active until {date}</Trans>
			</span>
		);
	else paid = <Trans>Active until {date}</Trans>;
	const share = record.quotaBytes > 0 ? Math.min(1, record.usedBytes / record.quotaBytes) : 0;
	return (
		<div className="py-2.5">
			<div className="flex items-center gap-3">
				<div className="min-w-0 flex-1 text-sm">
					<p className="font-medium">{paid}</p>
					<p className="text-xs text-muted-foreground">
						<Trans>
							{used} of {quota} used
						</Trans>
					</p>
					<div aria-hidden className="mt-1.5 h-1 max-w-56 overflow-hidden rounded-full bg-border">
						<div
							className="h-full rounded-full bg-muted-foreground"
							style={{ width: `${Math.max(share * 100, share > 0 ? 2 : 0)}%` }}
						/>
					</div>
				</div>
				{action}
			</div>
			{ending && (
				<Notice className="mt-2.5">
					<Trans>After {date}, your devices sync only when they're online at the same time.</Trans>
				</Notice>
			)}
		</div>
	);
}

/** The group's account: its paid time and storage, its number, and changing the number. */
export function HostedAccount({ record }: { record: AccountRecord | undefined }) {
	const { clipboard } = usePlatform();
	const { prefs, update } = usePrefs();
	const purchase = useCan("mailboxPurchase");
	const plans = useAppStorePlans();
	const appStore = !!plans && plans.length > 0;
	const [shown, setShown] = useState(false);
	const [changing, setChanging] = useState(false);
	const number = prefs.mailboxAccount;
	const current = useAccountFor(record, number);
	const save = (next: string) => {
		setChanging(false);
		void update("mailboxAccount", next);
	};
	if (!number || changing) return <NumberForm submitLabel={<Trans>Save</Trans>} onSave={save} />;
	const active = current && !("unknown" in current) && current.paidThrough > Date.now();
	const renewal = current && !("unknown" in current) ? current.renewal : null;
	const cardRenews =
		renewal?.via === "card" &&
		(renewal.state === "on" || renewal.state === "retrying" || renewal.state === "needs_card");
	const buy = purchase && (
		<a
			href={accountPageUrl(number)}
			{...external}
			className={buttonClasses({ variant: "secondary", size: "sm" })}
		>
			{active ? <Trans>Extend</Trans> : <Trans>Activate</Trans>}
			<ExternalLink aria-hidden className="size-3.5" />
		</a>
	);
	const textButton = "text-sm font-medium text-tint-ink hover:underline underline-offset-2";
	return (
		<div className="space-y-2">
			<div className="divide-y divide-border">
				{current &&
					("unknown" in current ? (
						<p className="py-2.5 text-sm text-destructive">
							<Trans>The mailbox doesn't recognize this account number</Trans>
						</p>
					) : (
						<PaidLines record={current} action={buy} />
					))}
				<div className="flex items-center gap-3 py-2.5">
					<div className="min-w-0 flex-1">
						<p className="text-sm font-medium">
							<Trans>Account number</Trans>
						</p>
						<p className="font-mono text-xs text-muted-foreground">
							{shown ? number : `••••• ••••• ••••• ••••• ${number.slice(-5)}`}
						</p>
					</div>
					<button type="button" onClick={() => setShown(!shown)} className={textButton}>
						{shown ? <Trans>Hide</Trans> : <Trans>Show</Trans>}
					</button>
					<button type="button" onClick={() => void clipboard.copy(number)} className={textButton}>
						<Trans>Copy</Trans>
					</button>
				</div>
			</div>
			{plans && plans.length > 0 && current && !("unknown" in current) && (
				<AppStoreRenewal cardRenews={cardRenews} plans={plans} />
			)}
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
				<button
					type="button"
					onClick={() => setChanging(true)}
					className="text-xs font-medium text-muted-foreground hover:text-foreground"
				>
					<Trans>Change account number</Trans>
				</button>
				{appStore && <RestorePurchase />}
				<DeleteAccount number={number} />
			</div>
		</div>
	);
}
