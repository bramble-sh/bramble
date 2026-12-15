// The hosted mailbox's App Store subscription on the Mailbox card, iOS only
// (docs/mailbox-app-store.md): the plans at the buyer's own prices, Restore, Apple's sheet to manage
// it, and deleting the account, which Apple requires in an app that creates accounts.

import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { fetchTransport } from "../../../../adapters/http";
import { useCan, usePlatform } from "../../../../context/PlatformContext";
import { usePrefs } from "../../../../hooks/usePrefs";
import {
	APP_STORE_PLANS,
	type AppStorePlan,
	type AppStoreSubscription,
	restore,
	type SubscribeOutcome,
	subscribe,
} from "../../../../sync/mailbox/app-store";
import { BillingError, deleteAccount } from "../../../../sync/mailbox/billing";
import { accountPageUrl } from "../../../../sync/mailbox/protocol";
import { Button } from "../../../components/ui/button";
import { InlineConfirm } from "../../../components/ui/inline-confirm";
import { Notice } from "../../../components/ui/notice";
import { useAppStoreDeps, useAppStorePlans } from "../../../hooks/useAppStore";
import { paidDate } from "../../../mailbox-expiry";

/** Apple's standard licence agreement, the Terms of Use a subscription must link to. */
const TERMS_URL = "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/";
const PRIVACY_URL = "https://bramble.sh/privacy";

const external = { target: "_blank", rel: "noreferrer noopener" } as const;
const textButton = "text-sm font-medium text-tint-ink hover:underline underline-offset-2";

function useFailure() {
	const { t } = useLingui();
	return (err: unknown) => {
		const code = err instanceof BillingError ? err.code : null;
		if (code === "network") return t`Can't reach Bramble right now.`;
		if (code === "rate_limited") return t`Too many tries. Wait a minute and try again.`;
		return t`Something went wrong. Try again.`;
	};
}

/** What a subscribe or restore came to, in a line; null for nothing to say. */
function useOutcomeLine() {
	return (outcome: SubscribeOutcome, restoring: boolean): ReactNode => {
		switch (outcome.kind) {
			case "subscribed":
				return restoring ? <Trans>Your subscription is on this account.</Trans> : null;
			case "other_account":
				return (
					<Trans>
						Your App Store subscription pays for another account. Sign in with its number to use it
						here.
					</Trans>
				);
			case "pending":
				return <Trans>Waiting for approval. The time is added once it's approved.</Trans>;
			case "none":
				return restoring ? <Trans>No subscription found for this Apple Account.</Trans> : null;
			case "cancelled":
				return null;
		}
	};
}

/**
 * The plans to subscribe to, at the prices StoreKit gives for this storefront, with what Apple asks
 * a subscription to say: its length, its price, that it renews, and the Terms and privacy links.
 * Nothing at all while the App Store offers no plans.
 */
export function AppStorePlans({ plans }: { plans: AppStorePlan[] }) {
	const { shell } = usePlatform();
	const { prefs, update } = usePrefs();
	const make = useAppStoreDeps();
	const failure = useFailure();
	const outcomeLine = useOutcomeLine();
	const [busy, setBusy] = useState<string | null>(null);
	const [line, setLine] = useState<ReactNode>(null);

	if (!make || plans.length === 0) return null;

	const buy = async (plan: AppStorePlan) => {
		setBusy(plan.id);
		setLine(null);
		try {
			const outcome = await subscribe(make(), plan.id);
			if (outcome.kind === "subscribed") {
				if (prefs.mailbox?.kind !== "hosted") await update("mailbox", { kind: "hosted" });
				void shell.mailboxSyncNow?.().catch(() => {});
			}
			setLine(outcomeLine(outcome, false));
		} catch (err) {
			setLine(failure(err));
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="space-y-2">
			<ul className="divide-y divide-border">
				{plans.map((plan) => (
					<li key={plan.id} className="flex items-center gap-3 py-2.5">
						<div className="min-w-0 flex-1 text-sm">
							<p className="font-medium">
								<PlanLength months={plan.months} />
							</p>
							<p className="text-xs text-muted-foreground">{plan.displayPrice}</p>
						</div>
						<Button
							variant="primary"
							size="sm"
							onClick={() => void buy(plan)}
							disabled={busy !== null}
						>
							{busy === plan.id ? <Trans>Subscribing…</Trans> : <Trans>Subscribe</Trans>}
						</Button>
					</li>
				))}
			</ul>
			<p className="text-xs text-muted-foreground leading-snug">
				<Trans>Renews automatically until you cancel.</Trans>{" "}
				<a href={TERMS_URL} {...external} className="underline underline-offset-2">
					<Trans>Terms of Use</Trans>
				</a>
				{" · "}
				<a href={PRIVACY_URL} {...external} className="underline underline-offset-2">
					<Trans>Privacy Policy</Trans>
				</a>
			</p>
			{line && (
				<p role="status" className="text-xs text-muted-foreground">
					{line}
				</p>
			)}
		</div>
	);
}

function PlanLength({ months }: { months: number }) {
	return months === 12 ? <Trans>1 year</Trans> : <Trans>{months} months</Trans>;
}

/** Restore: this Apple Account's subscription, claimed for this vault. */
export function RestorePurchase() {
	const { shell } = usePlatform();
	const { prefs, update } = usePrefs();
	const make = useAppStoreDeps();
	const failure = useFailure();
	const outcomeLine = useOutcomeLine();
	const [busy, setBusy] = useState(false);
	const [line, setLine] = useState<ReactNode>(null);
	if (!make) return null;
	const run = async () => {
		setBusy(true);
		setLine(null);
		try {
			const outcome = await restore(make());
			if (outcome.kind === "subscribed") {
				if (prefs.mailbox?.kind !== "hosted") await update("mailbox", { kind: "hosted" });
				void shell.mailboxSyncNow?.().catch(() => {});
			}
			setLine(outcomeLine(outcome, true));
		} catch (err) {
			setLine(failure(err));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="space-y-1">
			<button
				type="button"
				onClick={() => void run()}
				disabled={busy}
				className="text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-60"
			>
				{busy ? <Trans>Restoring…</Trans> : <Trans>Restore purchase</Trans>}
			</button>
			{line && (
				<p role="status" className="text-xs text-muted-foreground">
					{line}
				</p>
			)}
		</div>
	);
}

/** This Apple Account's subscription, as StoreKit has it now; undefined while it's read. */
function useSubscription(): AppStoreSubscription | null | undefined {
	const { shell } = usePlatform();
	const store = shell.appStore;
	const [current, setCurrent] = useState<AppStoreSubscription | null | undefined>(undefined);
	useEffect(() => {
		if (!store) return;
		let live = true;
		void store
			.current(APP_STORE_PLANS)
			.then((sub) => live && setCurrent(sub))
			.catch(() => live && setCurrent(null));
		return () => {
			live = false;
		};
	}, [store]);
	return current;
}

/**
 * The App Store's side of a signed-in account on iOS: when the subscription renews and Apple's
 * sheet to manage it, or Apple's word that a renewal failed; with none, the plans. Nothing while a
 * card renews the account, since it's renewing already.
 */
export function AppStoreRenewal({
	cardRenews,
	plans,
}: {
	cardRenews: boolean;
	plans: AppStorePlan[];
}) {
	const { shell } = usePlatform();
	const current = useSubscription();
	if (!shell.appStore || current === undefined) return null;
	if (!current) return cardRenews ? null : <AppStorePlans plans={plans} />;
	const date = current.expires ? paidDate(current.expires, i18n.locale || "en") : null;
	const manage = (
		<Button variant="secondary" size="sm" onClick={() => void shell.appStore?.manage()}>
			<Trans>Manage subscription</Trans>
		</Button>
	);
	if (current.retrying)
		return (
			<div className="space-y-2">
				<Notice>
					<Trans>The App Store couldn't renew it. Check your payment method.</Trans>
				</Notice>
				{manage}
			</div>
		);
	return (
		<div className="flex items-center gap-3 py-1">
			<p className="min-w-0 flex-1 text-sm">
				{current.renews && date ? <Trans>Renews {date}</Trans> : <Trans>Doesn't renew</Trans>}
			</p>
			{manage}
		</div>
	);
}

/**
 * Delete the account, its mailboxes and all they hold. In the app where the App Store sells the
 * mailbox, which Apple requires of an app that creates accounts; elsewhere, on the account page, as
 * buying is; and nowhere where neither is offered.
 */
export function DeleteAccount({ number }: { number: string }) {
	const { shell, http } = usePlatform();
	const { update } = usePrefs();
	const plans = useAppStorePlans();
	const inApp = !!plans && plans.length > 0;
	const website = useCan("mailboxPurchase");
	const current = useSubscription();
	const failure = useFailure();
	const [error, setError] = useState<string | null>(null);
	const trigger = "text-xs font-medium text-destructive hover:underline underline-offset-2";
	if (!inApp)
		return website ? (
			<a href={accountPageUrl(number)} {...external} className={trigger}>
				<Trans>Delete account</Trans>
			</a>
		) : null;
	const charging = !!current?.renews;
	return (
		<div className="space-y-1">
			<InlineConfirm
				layout="stacked"
				prompt={
					<Trans>
						Delete this account? The time left on it is lost, and your devices stop syncing through
						the mailbox. This can't be undone.
					</Trans>
				}
				note={
					charging ? (
						<span className="space-y-2">
							<span className="block">
								<Trans>Your App Store subscription keeps charging until you cancel it.</Trans>
							</span>
							<button
								type="button"
								onClick={() => void shell.appStore?.manage()}
								className={textButton}
							>
								<Trans>Manage subscription</Trans>
							</button>
						</span>
					) : undefined
				}
				confirmLabel={<Trans>Delete</Trans>}
				busyLabel={<Trans>Deleting…</Trans>}
				onConfirm={async () => {
					setError(null);
					await deleteAccount(http ?? fetchTransport, number);
					await update("mailbox", null);
					await update("mailboxAccount", null);
				}}
				onError={(err) => setError(failure(err))}
				trigger={(arm) => (
					<button type="button" onClick={arm} className={trigger}>
						<Trans>Delete account</Trans>
					</button>
				)}
			/>
			{error && <p className="text-xs text-destructive">{error}</p>}
		</div>
	);
}
