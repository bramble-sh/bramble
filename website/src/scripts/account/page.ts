// The account page (src/pages/account/index.astro): open an account behind ALTCHA, or take a
// number from an app's fragment or the field; then its status, buying time through Stripe, and
// redeeming a code from a Monero payment made by hand.

import { MAX_MONTHS, MIN_MONTHS, PRICE_PER_MONTH } from "@site/pricing";
import {
	type AccountStatusResponse,
	parseAccountNumber,
} from "@vault/core/src/sync/mailbox/protocol.ts";
import { formatStorage } from "@vault/core/src/util/storage-size.ts";
import {
	type AccountApi,
	AccountError,
	type AccountErrorCode,
	type Agreement,
	accountApi,
	type PastPurchase,
	type Purchase,
	type RenewalStatus,
	solveAltcha,
	type Where,
} from "./api";
import { currentTerms, downloadConfirmation } from "./confirmation";
import { countries, PROVINCES } from "./countries";
import { BILLING_URL, MAILBOX_URL } from "./endpoints";
import { forget, PAID_THROUGH_KEY, remember, rememberedNumber, takeNumberFromUrl } from "./session";

const MESSAGES: Record<AccountErrorCode, string> = {
	rate_limited: "Too many tries. Wait a minute and try again.",
	challenge_failed: "The browser check didn't go through. Try again.",
	account_unknown: "That account number isn't recognized.",
	payment_provider: "The payment provider didn't answer. Try again shortly.",
	nothing_to_refund: "That purchase can't be refunded.",
	renewal_off: "Auto-renew is off.",
	app_store_renews: "Your App Store subscription already renews this account.",
	account_held: "This account can't take more time. Write to support@bramble.sh.",
	code_unknown: "That code isn't recognized, or it was used already.",
	try_again: "That didn't go through. Try again.",
	network: "Can't reach Bramble right now.",
	bad_request: "Something went wrong. Try again.",
	unexpected: "Something went wrong. Try again.",
};

export const messageFor = (err: unknown): string =>
	MESSAGES[err instanceof AccountError ? err.code : "unexpected"];

/** The whole number of months a field names, or null when it can't be bought. Billing checks too. */
export function chosenMonths(value: string): number | null {
	const months = Number(value);
	return value.trim() !== "" &&
		Number.isInteger(months) &&
		months >= MIN_MONTHS &&
		months <= MAX_MONTHS
		? months
		: null;
}

/** Cents as the buyer's locale writes that currency. */
export const money = (cents: number, currency: string): string =>
	new Intl.NumberFormat(undefined, { style: "currency", currency }).format(cents / 100);

export const dateOf = (ms: number): string =>
	new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** The paid-time line, worded as the app words it. */
export function paidLine(status: AccountStatusResponse, now = Date.now()): string {
	if (status.frozen) return "Posting is paused for this account";
	if (status.paidThrough === 0) return "Not active yet";
	if (status.paidThrough <= now) return `Ended ${dateOf(status.paidThrough)}`;
	return `Active until ${dateOf(status.paidThrough)}`;
}

const DAY_MS = 86_400_000;
/** How long before the paid time ends a renewal is charged (billing's RENEW_LEAD_MS). */
const RENEW_LEAD_MS = 7 * DAY_MS;

/** Where auto-renew stands, in a sentence: when it renews and for how much, or what it needs. */
export function renewalLine(renewal: RenewalStatus, paidThrough: number, now = Date.now()): string {
	if (renewal.appStore)
		return "Renews through the App Store. Manage it in your iPhone or iPad's settings.";
	switch (renewal.state) {
		case "off":
			return "Auto-renew is off.";
		case "pending":
			return "Waiting for your card. Finish saving it at Stripe, or turn auto-renew off.";
		case "retrying":
			return "Your card couldn't be charged. Trying again before the mailbox ends.";
		case "needs_card":
			return "Your card needs attention: your bank wants to confirm it, or it no longer works. Save a card to renew.";
		case "on": {
			const months = renewal.months ?? 0;
			const on = dateOf(Math.max(paidThrough - RENEW_LEAD_MS, now));
			return `On. Renews on ${on} for ${months} months, $${months * PRICE_PER_MONTH} plus tax.`;
		}
	}
}

const REFUND_WINDOW_MS = 14 * DAY_MS;

/** Why a purchase that billing won't refund can't be, for its disabled Refund. */
export function noRefundReason(past: PastPurchase, now = Date.now()): string {
	if (past.refunded) return "Already refunded";
	return Date.parse(past.day) + REFUND_WINDOW_MS <= now
		? "The 14-day refund window has passed"
		: "This purchase can't be refunded";
}

/** What "Refund" asks before it refunds: what comes back, the days kept, and auto-renew going off. */
export function refundQuestion(
	amount: string,
	paidFor: number,
	refundDays: number,
	renewing: boolean,
): string {
	const days =
		paidFor === 0
			? `All ${refundDays} days come off the account.`
			: `You pay for ${paidFor} ${paidFor === 1 ? "day" : "days"}, and the other ${refundDays} come off the account.`;
	return `Refund ${amount}? ${days}${renewing ? " Auto-renew turns off." : ""}`;
}

/** How full the mailbox is, 0 to 1, for its bar. */
export const usedShare = (status: AccountStatusResponse): number =>
	status.quotaBytes > 0 ? Math.min(1, status.usedBytes / status.quotaBytes) : 0;

export const usedLine = (status: AccountStatusResponse): string =>
	`${formatStorage(status.usedBytes, navigator.language)} of ${formatStorage(status.quotaBytes, navigator.language)} used`;

/** A button whose action is running: disabled, with a spinner (starwind.css) and aria-busy. */
function working(button: HTMLButtonElement, on: boolean): void {
	button.disabled = on;
	if (on) button.setAttribute("aria-busy", "true");
	else button.removeAttribute("aria-busy");
}

/** An element of the page by its data-account name. */
export function part<T extends HTMLElement = HTMLElement>(name: string): T {
	const found = document.querySelector<T>(`[data-account="${name}"]`);
	if (!found) throw new Error(`the account page has no "${name}"`);
	return found;
}

export function start(
	api: AccountApi = accountApi({ billing: BILLING_URL, mailbox: MAILBOX_URL }),
) {
	const error = part("error");
	const showError = (message: string | null) => {
		error.textContent = message ?? "";
		error.hidden = !message;
	};
	const create = part<HTMLButtonElement>("create");
	const agree = part<HTMLInputElement>("agree");
	const checking = part("checking");
	const input = part<HTMLInputElement>("number-input");
	const numberError = part("number-error");
	/** The months: one of the tiles, or Other's own field. */
	const months = part<HTMLInputElement>("months");
	const monthTiles = [...document.querySelectorAll<HTMLInputElement>('input[name="months"]')];
	const otherMonths = () => monthTiles.find((tile) => tile.checked)?.value === "other";
	const monthsValue = () =>
		otherMonths() ? months.value : (monthTiles.find((tile) => tile.checked)?.value ?? "");
	const pay = part<HTMLButtonElement>("pay");
	// Offered with a card while auto-renew is off; once it's on, it's managed under Mailbox.
	const renewRow = part("renew-row");
	const renew = part<HTMLInputElement>("renew");
	const redeem = part<HTMLButtonElement>("redeem");
	const codeInput = part<HTMLInputElement>("code-input");
	// Monero's price: the months above, and where the buyer lives, for the tax.
	const countrySelect = part<HTMLSelectElement>("country");
	const provinceField = part("province-field");
	const provinceSelect = part<HTMLSelectElement>("province");
	const priceButton = part<HTMLButtonElement>("monero-price");
	const priceLine = part("monero-quote");
	const supportLink = part<HTMLAnchorElement>("monero-email");
	const payPart = part("monero-pay");
	part("monero-copy").addEventListener("click", () => {
		void navigator.clipboard.writeText(part("monero-address").textContent ?? "");
	});
	for (const { code, name } of countries()) countrySelect.add(new Option(name, code));
	let number: string | null = null;
	let shown = false;
	let paidThrough = 0;
	let renewal: RenewalStatus = { state: "off" };
	let agreement: Agreement | null = null;
	/** Switched off just now: the line says the card went too. */
	let renewalStopped = false;
	const renewalMonths = part<HTMLSelectElement>("renewal-months");
	const renewalSwitch = part<HTMLButtonElement>("renewal-switch");
	const renewalSave = part<HTMLButtonElement>("renewal-save");
	const renewalReplace = part<HTMLButtonElement>("renewal-replace");
	/** Set before anything awaits, so a second click while one runs does nothing. */
	let busy = false;

	async function refresh() {
		if (!number) return;
		try {
			const status = await api.status(number);
			paidThrough = status.paidThrough;
			paintRenewal();
			part("paid").textContent = paidLine(status);
			part("buy-heading").textContent = status.paidThrough > Date.now() ? "Extend" : "Activate";
			part("used").textContent = usedLine(status);
			part("used-bar").style.width = `${usedShare(status) * 100}%`;
			// Nothing to show before any time is bought.
			part("storage").hidden = status.paidThrough === 0 && status.usedBytes === 0;
			showError(null);
		} catch (err) {
			part("paid").textContent = "";
			part("storage").hidden = true;
			part("buy-heading").textContent = "Activate or extend";
			showError(messageFor(err));
		}
	}

	async function loadRenewal() {
		if (!number) return;
		try {
			renewal = await api.renewal(number);
			paintRenewal();
		} catch (err) {
			showError(messageFor(err));
		}
	}

	function paintRenewal() {
		const { state } = renewal;
		if (renewal.months) renewalMonths.value = String(renewal.months);
		// Off, the switch saves a card without buying, while a renewal is over 7 days away; nearer,
		// choosing a card to buy time offers it.
		const offered = paidThrough - RENEW_LEAD_MS > Date.now();
		const appStore = renewal.appStore === true;
		part("renewal-body").hidden = state === "off" && !renewalStopped && !offered && !appStore;
		// The App Store's subscription is managed on the iPhone or iPad, not here.
		renewalSwitch.hidden = appStore;
		part("delete-app-store-note").hidden = !appStore;
		part("renewal-state").textContent =
			renewalLine(renewal, paidThrough) +
			(renewalStopped && state === "off" ? " Your card was deleted at Stripe." : "");
		renewalSwitch.setAttribute("aria-checked", state === "off" ? "false" : "true");
		part("renewal-months-row").hidden = state === "off" || appStore;
		// Saving a card is what's left to do while it waits for one; otherwise it's a choice.
		renewalSave.hidden = appStore || (state !== "pending" && state !== "needs_card");
		renewalReplace.hidden = appStore || (state !== "on" && state !== "retrying");
		paintPay();
	}

	/** Save a card through Stripe's setup Checkout: auto-renew's first, or another one. */
	async function saveCard(button: HTMLButtonElement) {
		if (busy || !number) return;
		busy = true;
		working(button, true);
		showError(null);
		try {
			const url = await api.startRenewal(number, Number(renewalMonths.value));
			if (!url.startsWith("https://")) throw new AccountError("unexpected");
			location.assign(url);
		} catch (err) {
			showError(messageFor(err));
			busy = false;
			working(button, false);
			// The switch goes back to what billing says.
			paintRenewal();
		}
	}
	renewalSave.addEventListener("click", () => void saveCard(renewalSave));
	renewalReplace.addEventListener("click", () => void saveCard(renewalReplace));
	/** Flipped on, it leaves for Stripe to save a card; flipped off, the card is deleted. */
	renewalSwitch.addEventListener("click", async () => {
		if (busy || !number) return;
		if (renewal.state === "off") {
			renewalSwitch.setAttribute("aria-checked", "true");
			return void saveCard(renewalSwitch);
		}
		busy = true;
		working(renewalSwitch, true);
		renewalSwitch.setAttribute("aria-checked", "false");
		showError(null);
		try {
			await api.stopRenewal(number);
			renewal = { state: "off" };
			renewalStopped = true;
		} catch (err) {
			showError(messageFor(err));
		} finally {
			busy = false;
			working(renewalSwitch, false);
			paintRenewal();
		}
	});
	renewalMonths.addEventListener("change", async () => {
		const months = Number(renewalMonths.value);
		if (!number || renewal.state === "off") return;
		showError(null);
		try {
			await api.renewalMonths(number, months);
			renewal = { ...renewal, months };
			paintRenewal();
		} catch (err) {
			showError(messageFor(err));
		}
	});

	async function loadPurchases() {
		if (!number) return;
		let listed: Awaited<ReturnType<AccountApi["purchases"]>>;
		try {
			listed = await api.purchases(number);
		} catch (err) {
			showError(messageFor(err));
			return;
		}
		const { refundable, history } = listed;
		agreement = listed.agreement;
		part("terms").hidden = agreement !== null;
		part("purchases").replaceChildren(
			...history.map((past) =>
				purchaseRow(
					past,
					refundable.find((p) => p.id === past.id),
				),
			),
		);
		part("no-purchases").hidden = history.length > 0;
		part("purchases-kept").hidden = history.length === 0;
		part("delete-refund-note").hidden = refundable.length === 0;
	}

	const agreeNow = part<HTMLButtonElement>("terms-agree");
	agreeNow.addEventListener("click", async () => {
		if (busy || !number) return;
		busy = true;
		working(agreeNow, true);
		showError(null);
		try {
			await api.agree(number, (await currentTerms()).effective);
			await loadPurchases();
		} catch (err) {
			showError(messageFor(err));
		} finally {
			busy = false;
			working(agreeNow, false);
		}
	});

	/** A purchase's row, from the page's template: "Refund", while it can be, asks before it refunds. */
	function purchaseRow(past: PastPurchase, purchase?: Purchase): HTMLElement {
		const template = part<HTMLTemplateElement>("purchase-row").content.firstElementChild;
		const row = template?.cloneNode(true) as HTMLElement;
		const slot = <T extends HTMLElement = HTMLElement>(name: string) =>
			row.querySelector(`[data-row="${name}"]`) as T;
		const refund = slot<HTMLButtonElement>("refund");
		const confirm = slot("confirm");
		const yes = slot<HTMLButtonElement>("yes");
		slot("label").textContent =
			`${past.day}: ${past.days} days${past.refunded ? ", refunded" : ""}`;
		const download = slot<HTMLButtonElement>("download");
		download.setAttribute("aria-label", `Download the confirmation of ${past.day}`);
		download.addEventListener("click", async () => {
			download.disabled = true;
			showError(null);
			try {
				await downloadConfirmation(past, agreement);
			} catch {
				showError("The confirmation couldn't be made. Try again.");
			} finally {
				download.disabled = false;
			}
		});
		if (!purchase) {
			const why = noRefundReason(past);
			refund.disabled = true;
			refund.setAttribute("aria-description", why);
			slot("refund-why").title = why;
			return row;
		}
		const paidFor = purchase.days - purchase.refundDays;
		const asking = (on: boolean) => {
			// Asked when shown, so it knows whether auto-renew is on now.
			if (on)
				slot("question").textContent = refundQuestion(
					money(purchase.refundAmount, purchase.currency),
					paidFor,
					purchase.refundDays,
					renewal.state !== "off",
				);
			refund.hidden = on;
			confirm.hidden = !on;
		};
		refund.addEventListener("click", () => asking(true));
		slot("keep").addEventListener("click", () => asking(false));
		yes.addEventListener("click", async () => {
			if (busy || !number) return;
			busy = true;
			yes.disabled = true;
			showError(null);
			// Billing turns auto-renew off first, even if Stripe then fails the refund.
			const renewing = renewal.state !== "off";
			try {
				const refunded = await api.refund(number, purchase.id);
				const message = part("refund-message");
				message.textContent = `Refunded ${money(refunded.amount, refunded.currency)}. ${refunded.days} days came off the account.`;
				message.hidden = false;
				await Promise.all([loadPurchases(), refresh(), loadRenewal()]);
			} catch (err) {
				showError(messageFor(err));
				asking(false);
				await loadRenewal();
			} finally {
				if (renewing && renewal.state === "off") {
					renewalStopped = true;
					paintRenewal();
				}
				busy = false;
				yes.disabled = false;
			}
		});
		return row;
	}

	/** The number masked unless asked for, as the app shows it; in full just after it is made. */
	function paintNumber() {
		if (!number) return;
		const shownAs = part("number");
		shownAs.textContent = shown ? number : `••••• ••••• ••••• ••••• ${number.slice(-5)}`;
		// In full it's read and copied out, so it's large; masked, it only says which account this is.
		shownAs.classList.toggle("text-xl", shown);
		shownAs.classList.toggle("text-muted-foreground", !shown);
		part("show").textContent = shown ? "Hide" : "Show";
	}

	function showAccount(next: string, created: boolean) {
		number = next;
		shown = created;
		part("confirm").hidden = true;
		part("start").hidden = true;
		part("account").hidden = false;
		part("created").hidden = !created;
		paintNumber();
		part("refund-message").hidden = true;
		part("terms").hidden = true;
		part("notice").hidden = true;
		askingToDelete(false);
		renewal = { state: "off" };
		renewalStopped = false;
		paintRenewal();
		void refresh();
		void loadPurchases();
		void loadRenewal();
	}

	function showStart() {
		number = null;
		part("confirm").hidden = true;
		part("start").hidden = false;
		part("account").hidden = true;
		part("terms").hidden = true;
		showError(null);
	}

	/** A number from a link, shown in full: anyone can send one, so it's used only once the visitor
	 * says it's theirs. */
	let offered: string | null = null;
	function showConfirm(next: string) {
		offered = next;
		part("start").hidden = true;
		part("account").hidden = true;
		part("confirm").hidden = false;
		part("confirm-number").textContent = next;
	}
	part("confirm-yes").addEventListener("click", () => {
		if (!offered) return;
		remember(offered);
		showAccount(offered, false);
		offered = null;
	});
	part("confirm-no").addEventListener("click", () => {
		offered = null;
		showStart();
	});

	const allowCreate = () => {
		create.disabled = busy || !agree.checked;
	};
	agree.addEventListener("change", allowCreate);
	// A reload can keep the box ticked.
	allowCreate();
	create.addEventListener("click", async () => {
		if (busy) return;
		busy = true;
		working(create, true);
		checking.hidden = false;
		showError(null);
		try {
			// Terms that can't be read don't stop it: the account page asks again.
			const [altcha, terms] = await Promise.all([
				api.challenge().then(solveAltcha),
				currentTerms().then(
					(t) => t.effective,
					() => undefined,
				),
			]);
			const opened = parseAccountNumber(await api.openAccount(altcha, terms));
			if (!opened) throw new AccountError("unexpected");
			remember(opened);
			showAccount(opened, true);
		} catch (err) {
			showError(messageFor(err));
		} finally {
			busy = false;
			working(create, false);
			allowCreate();
			checking.hidden = true;
		}
	});

	part<HTMLFormElement>("number-form").addEventListener("submit", (event) => {
		event.preventDefault();
		const parsed = parseAccountNumber(input.value);
		numberError.hidden = !!parsed;
		if (!parsed) return;
		input.value = "";
		remember(parsed);
		showAccount(parsed, false);
	});

	/** Other's field shows only with Other; Pay names the total, and waits for a number it can buy. */
	function paintMonths() {
		const other = otherMonths();
		part("other-months").hidden = !other;
		const chosen = chosenMonths(monthsValue());
		part("months-error").hidden = !other || chosen !== null;
		pay.textContent = chosen === null ? "Pay" : `Pay $${chosen * PRICE_PER_MONTH}`;
		paintPay();
		paintMonero();
	}
	/** Where the buyer said they live, once it's enough for the tax; null until then. */
	function where(): Where | null {
		const country = countrySelect.value;
		if (!country) return null;
		if (!PROVINCES[country]) return { country };
		return provinceSelect.value ? { country, province: provinceSelect.value } : null;
	}

	/** A changed answer takes the old price away; the email names the order once it's priced. */
	function paintMonero() {
		provinceField.hidden = !PROVINCES[countrySelect.value];
		priceLine.hidden = true;
		payPart.hidden = true;
		supportLink.href = "mailto:support@bramble.sh";
		paintPriceButton();
	}
	function paintPriceButton() {
		priceButton.disabled = busy || chosenMonths(monthsValue()) === null || !where();
	}
	/** What a price is for, so an answer for an order since changed is dropped. */
	const moneroOrder = () => JSON.stringify([chosenMonths(monthsValue()), where()]);
	countrySelect.addEventListener("change", () => {
		provinceSelect.length = 1;
		for (const { code, name } of PROVINCES[countrySelect.value] ?? [])
			provinceSelect.add(new Option(name, code));
		paintMonero();
	});
	provinceSelect.addEventListener("change", paintMonero);

	priceButton.addEventListener("click", async () => {
		const chosen = chosenMonths(monthsValue());
		const at = where();
		if (busy || chosen === null || !at) return;
		const asked = moneroOrder();
		busy = true;
		working(priceButton, true);
		paintPay();
		showError(null);
		try {
			const quote = await api.moneroQuote(chosen, at, await solveAltcha(await api.challenge()));
			if (moneroOrder() !== asked) return;
			const dollars = money(quote.total, quote.currency);
			// Without today's rate there's no amount to send, so no address either.
			const said = quote.xmr
				? `${dollars} with tax, at least ${quote.xmr} XMR at today's rate.`
				: `${dollars} with tax. Today's Monero rate isn't available right now: try again shortly.`;
			// Shown empty first, then filled, so a screen reader hears the status change.
			priceLine.textContent = "";
			priceLine.hidden = false;
			requestAnimationFrame(() => {
				if (moneroOrder() === asked) priceLine.textContent = said;
			});
			payPart.hidden = !quote.xmr;
			part("monero-xmr").textContent = `${quote.xmr} XMR`;
			const place = [
				countrySelect.selectedOptions[0]?.text,
				at.province ? provinceSelect.selectedOptions[0]?.text : null,
			]
				.filter(Boolean)
				.join(", ");
			const order = [
				`${chosen} months, ${place}`,
				quote.xmr ? `Quoted: ${dollars}, at least ${quote.xmr} XMR` : null,
				"Transaction ID: ",
			].filter(Boolean);
			supportLink.href = `mailto:support@bramble.sh?subject=${encodeURIComponent("Monero order")}&body=${encodeURIComponent(order.join("\n"))}`;
		} catch (err) {
			showError(messageFor(err));
		} finally {
			busy = false;
			working(priceButton, false);
			paintPriceButton();
			paintPay();
		}
	});

	months.addEventListener("input", paintMonths);
	for (const tile of monthTiles) tile.addEventListener("change", paintMonths);

	/** Auto-renew is offered while it's off; Pay waits for a number of months it can buy. */
	function paintPay() {
		renewRow.hidden = renewal.state !== "off" || renewal.appStore === true;
		pay.disabled = busy || chosenMonths(monthsValue()) === null;
		paintPriceButton();
	}

	/** Checkout by card: Stripe's page, with the paid time remembered for the paid page to tell when
	 * the new time lands. */
	async function checkout() {
		const chosen = chosenMonths(monthsValue());
		if (busy || !number || chosen === null) return;
		const renewing = renewal.state === "off" && renew.checked;
		busy = true;
		working(pay, true);
		paintPay();
		showError(null);
		try {
			const url = await api.checkout(
				number,
				chosen,
				await solveAltcha(await api.challenge()),
				renewing,
			);
			if (!url.startsWith("https://")) throw new AccountError("unexpected");
			sessionStorage.setItem(PAID_THROUGH_KEY, String(paidThrough));
			location.assign(url);
		} catch (err) {
			showError(messageFor(err));
			busy = false;
			working(pay, false);
			paintPay();
		}
	}
	pay.addEventListener("click", () => void checkout());

	/** A code from a Monero payment: its days land, and the status shows them. */
	part<HTMLFormElement>("redeem-form").addEventListener("submit", async (event) => {
		event.preventDefault();
		const code = codeInput.value.trim();
		if (busy || !number || !code) return;
		busy = true;
		working(redeem, true);
		showError(null);
		part("redeemed").hidden = true;
		try {
			const days = await api.redeem(number, code, await solveAltcha(await api.challenge()));
			part("redeemed").textContent = `Added ${days} days.`;
			part("redeemed").hidden = false;
			codeInput.value = "";
			await refresh();
		} catch (err) {
			showError(messageFor(err));
		} finally {
			busy = false;
			working(redeem, false);
		}
	});

	part("show").addEventListener("click", () => {
		shown = !shown;
		paintNumber();
	});
	part("copy").addEventListener("click", () => {
		if (number) void navigator.clipboard.writeText(number);
	});
	part("sign-out").addEventListener("click", () => {
		forget();
		showStart();
	});

	function askingToDelete(on: boolean) {
		part("delete").hidden = on;
		part("delete-confirm").hidden = !on;
	}
	part("delete").addEventListener("click", () => askingToDelete(true));
	part("delete-keep").addEventListener("click", () => askingToDelete(false));
	const deleteYes = part<HTMLButtonElement>("delete-yes");
	deleteYes.addEventListener("click", async () => {
		if (busy || !number) return;
		busy = true;
		deleteYes.disabled = true;
		showError(null);
		try {
			await api.deleteAccount(number);
			forget();
			showStart();
			part("notice").hidden = false;
		} catch (err) {
			showError(messageFor(err));
		} finally {
			busy = false;
			deleteYes.disabled = false;
		}
	});

	// Back from Stripe may restore this page from the browser's cache just as it was left, in the
	// middle of a checkout: let go of it and read the account again.
	window.addEventListener("pageshow", (event) => {
		if (!event.persisted) return;
		busy = false;
		working(pay, false);
		working(create, false);
		working(renewalSwitch, false);
		working(renewalSave, false);
		working(renewalReplace, false);
		working(redeem, false);
		working(agreeNow, false);
		working(priceButton, false);
		// After the spinners go, so Create, Pay and the price wait again for what they need.
		allowCreate();
		paintMonths();
		checking.hidden = true;
		void refresh();
		void loadPurchases();
		void loadRenewal();
	});

	// Back from saving auto-renew's card at Stripe: say so once, and take it out of the address.
	const params = new URLSearchParams(location.search);
	if (params.get("renewal") === "saved") {
		part("renewal-saved").hidden = false;
		params.delete("renewal");
		const rest = params.toString();
		history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
	}

	paintMonths();
	const arrived = takeNumberFromUrl();
	const known = rememberedNumber();
	if (arrived && arrived !== known) showConfirm(arrived);
	else if (known) showAccount(known, false);
	else showStart();
}
