import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { CalendarClock, ExternalLink, X } from "lucide-react";
import { useState } from "react";
import type { MailboxExpiry } from "../hooks/useMailboxExpiry";
import { paidDate } from "../mailbox-expiry";
import { Button, buttonClasses } from "./ui/button";
import { InlineConfirm } from "./ui/inline-confirm";

/**
 * The hosted mailbox's paid time is ending or has ended, styled like SupportCard. On iOS it offers
 * the App Store subscription, from the Mailbox page. With card auto-renew on it says when and for
 * how much it renews instead, and with a card that failed, what happens next. See
 * docs/mailbox-service.md, "The paid-time card" and "Auto-renew", and docs/mailbox-app-store.md.
 */
export function MailboxExpiryCard({
	expiry,
	onBuy,
}: {
	expiry: MailboxExpiry;
	/** The link to the account page was followed. */
	onBuy(): void;
}) {
	const { t } = useLingui();
	const date = paidDate(expiry.paidThrough, i18n.locale || "en");
	const ended = expiry.stage === "ended";
	const [stopping, setStopping] = useState(false);
	const { renewal } = expiry;
	if (renewal?.state === "on" && expiry.buyUrl) {
		const on = paidDate(renewal.renewsOn, i18n.locale || "en");
		const amount = i18n.number(renewal.months * 2, { style: "currency", currency: "USD" });
		return (
			<div className="relative shrink-0 mt-3 rounded-lg border border-border bg-muted/40 p-3 space-y-2">
				{expiry.onClose && (
					<Button
						variant="ghost"
						size="none"
						onClick={expiry.onClose}
						aria-label={t`Dismiss`}
						className="absolute top-1.5 inset-e-1.5 p-1.5 text-muted-foreground"
					>
						<X className="w-3.5 h-3.5" />
					</Button>
				)}
				<p className="flex items-center gap-1.5 pe-6 text-sm">
					<CalendarClock className="w-4 h-4 shrink-0 text-primary" />
					<Trans>
						Renews on {on} for {amount} plus tax
					</Trans>
				</p>
				<a
					href={expiry.buyUrl}
					target="_blank"
					rel="noreferrer noopener"
					onClick={onBuy}
					className={buttonClasses({ variant: "secondary", size: "sm" })}
				>
					<Trans>Manage auto-renew</Trans>
					<ExternalLink className="w-3.5 h-3.5" />
				</a>
			</div>
		);
	}
	const failing = renewal?.state === "retrying" || renewal?.state === "needs_card";
	return (
		<div className="relative shrink-0 mt-3 rounded-lg border border-border bg-muted/40 p-3 space-y-2">
			{expiry.onClose && (
				<Button
					variant="ghost"
					size="none"
					onClick={expiry.onClose}
					aria-label={t`Dismiss`}
					className="absolute top-1.5 inset-e-1.5 p-1.5 text-muted-foreground"
				>
					<X className="w-3.5 h-3.5" />
				</Button>
			)}
			{renewal?.state === "needs_card" && (
				<p className="pe-6 text-sm font-medium">
					<Trans>Your card needs attention</Trans>
				</p>
			)}
			{renewal?.state === "retrying" && (
				<p className="pe-6 text-sm">
					<Trans>Your card couldn't be charged. Trying again before the mailbox ends.</Trans>
				</p>
			)}
			{renewal?.state === "stopped" && (
				<p className="pe-6 text-sm">
					<Trans>Auto-renew stopped: your card was declined</Trans>
				</p>
			)}
			<p className="flex items-center gap-1.5 pe-6 text-sm">
				<CalendarClock className="w-4 h-4 shrink-0 text-primary" />
				{ended ? <Trans>Mailbox ended {date}</Trans> : <Trans>Mailbox active until {date}</Trans>}
			</p>
			<p className="pe-6 text-xs text-muted-foreground">
				{ended ? (
					<Trans>Your devices sync only when they're online together.</Trans>
				) : (
					<Trans>After that, your devices sync only when they're online together.</Trans>
				)}
			</p>
			<div className="flex flex-wrap items-center gap-2">
				{expiry.appStore && !stopping && (
					<Button variant="primary" size="sm" onClick={expiry.appStore.run}>
						{expiry.appStore.action === "manage" ? (
							<Trans>Manage subscription</Trans>
						) : (
							<Trans>Subscribe</Trans>
						)}
					</Button>
				)}
				{/* An anchor: the extension opens it in a new tab, the apps in the browser. */}
				{expiry.buyUrl && !stopping && (
					<a
						href={expiry.buyUrl}
						target="_blank"
						rel="noreferrer noopener"
						onClick={onBuy}
						className={buttonClasses({ variant: "primary", size: "sm" })}
					>
						{renewal?.state === "needs_card" ? (
							<Trans>Save a card</Trans>
						) : failing ? (
							<Trans>Manage auto-renew</Trans>
						) : ended ? (
							<Trans>Activate</Trans>
						) : (
							<Trans>Extend</Trans>
						)}
						<ExternalLink className="w-3.5 h-3.5" />
					</a>
				)}
				<InlineConfirm
					variant="destructiveOutline"
					layout="stacked"
					armed={stopping}
					onArmedChange={setStopping}
					className="w-full"
					prompt={<Trans>Every device stops syncing through it.</Trans>}
					note={
						expiry.buyUrl ? (
							<Trans>Your account stays. To delete it, use the account page.</Trans>
						) : undefined
					}
					confirmLabel={<Trans>Stop</Trans>}
					onConfirm={expiry.onStop}
					trigger={(arm) => (
						<Button variant="secondary" size="sm" onClick={arm} className="text-muted-foreground">
							<Trans>Stop using the mailbox</Trans>
						</Button>
					)}
				/>
			</div>
		</div>
	);
}
