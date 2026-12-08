// The account page (src/pages/account/index.astro): open an account behind ALTCHA, or take a
// number from an app's fragment or the field; then its status, and buying time through Stripe.

import {
	type AccountStatusResponse,
	parseAccountNumber,
} from "@vault/core/src/sync/mailbox/protocol.ts";
import { formatStorage } from "@vault/core/src/util/storage-size.ts";
import {
	type AccountApi,
	AccountError,
	type AccountErrorCode,
	accountApi,
	type PaymentMethod,
	type Purchase,
	type RenewalStatus,
	solveAltcha,
	type Where,
} from "./api";
import { countries, PROVINCES } from "./countries";
import { BILLING_URL, MAILBOX_URL } from "./endpoints";
import { MAX_MONTHS, MIN_MONTHS, PRICE_PER_MONTH, totalFor } from "./pricing";
import { forget, PAID_THROUGH_KEY, remember, rememberedNumber, takeNumberFromUrl } from "./session";

const MESSAGES: Record<AccountErrorCode, string> = {
	rate_limited: "Too many tries. Wait a minute and try again.",
	challenge_failed: "The browser check didn't go through. Try again.",
	account_unknown: "That account number isn't recognized.",
	payment_provider: "The payment provider didn't answer. Try again shortly.",
	method_unavailable:
		"Paying with Bitcoin or Monero isn't available right now. You can pay by card.",
	nothing_to_refund: "That purchase can't be refunded.",
	renewal_off: "Auto-renew is off.",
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
	if (status.paidThrough === 0) return "No paid time yet";
	if (status.paidThrough <= now) return `Paid time ended ${dateOf(status.paidThrough)}`;
	return `Paid through ${dateOf(status.paidThrough)}`;
}

const DAY_MS = 86_400_000;
/** How long before the paid time ends a renewal is charged (billing's RENEW_LEAD_MS). */
const RENEW_LEAD_MS = 7 * DAY_MS;

/** Where auto-renew stands, in a sentence: when it renews and for how much, or what it needs. */
export function renewalLine(renewal: RenewalStatus, paidThrough: number, now = Date.now()): string {
	switch (renewal.state) {
		case "off":
			return "Auto-renew is off.";
		case "pending":
			return "Waiting for your card. Finish saving it at Stripe, or turn auto-renew off.";
		case "retrying":
			return "Your card couldn't be charged. Bramble tries again before your paid time ends.";
		case "needs_card":
			return "Your card needs attention: your bank wants to confirm it, or it no longer works. Save a card to renew.";
		case "on": {
			const months = renewal.months ?? 0;
			const on = dateOf(Math.max(paidThrough - RENEW_LEAD_MS, now));
			return `On. Renews on ${on} for ${months} months, $${months * PRICE_PER_MONTH} plus tax.`;
		}
	}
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
	const checking = part("checking");
	const input = part<HTMLInputElement>("number-input");
	const numberError = part("number-error");
	const months = part<HTMLInputElement>("months");
	/** The three ways to pay, each its own button of the same weight. */
	const payButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-pay]")];
	// A coin asks where the buyer lives first, for tax; a card's checkout asks for its address.
	const where = part("where");
	const countrySelect = part<HTMLSelectElement>("country");
	const provinceField = part("province-field");
	const provinceSelect = part<HTMLSelectElement>("province");
	const whereContinue = part<HTMLButtonElement>("where-continue");
	let coin: PaymentMethod | null = null;
	for (const { code, name } of countries()) countrySelect.add(new Option(name, code));
	let number: string | null = null;
	let shown = false;
	let paidThrough = 0;
	let renewal: RenewalStatus = { state: "off" };
	/** Switched off just now: the line says the card went too. */
	let renewalStopped = false;
	const renewalMonths = part<HTMLSelectElement>("renewal-months");
	const renewalSwitch = part<HTMLButtonElement>("renewal-switch");
	// Choosing a card offers auto-renew first, while it's off; Continue goes to Stripe.
	const cardStep = part("card-step");
	const cardRenew = part<HTMLButtonElement>("card-renew");
	const cardContinue = part<HTMLButtonElement>("card-continue");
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
			part("used").textContent = usedLine(status);
			showError(null);
		} catch (err) {
			part("paid").textContent = "";
			part("used").textContent = "";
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
		part("renewal-body").hidden = state === "off" && !renewalStopped && !offered;
		part("renewal-state").textContent =
			renewalLine(renewal, paidThrough) +
			(renewalStopped && state === "off" ? " Your card was deleted at Stripe." : "");
		renewalSwitch.setAttribute("aria-checked", state === "off" ? "false" : "true");
		part("renewal-months-row").hidden = state === "off";
		// Saving a card is what's left to do while it waits for one; otherwise it's a choice.
		renewalSave.hidden = state !== "pending" && state !== "needs_card";
		renewalReplace.hidden = state !== "on" && state !== "retrying";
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
		let purchases: Purchase[];
		try {
			purchases = await api.purchases(number);
		} catch (err) {
			showError(messageFor(err));
			return;
		}
		part("purchases").replaceChildren(...purchases.map(purchaseRow));
		part("no-purchases").hidden = purchases.length > 0;
		part("delete-refund-note").hidden = purchases.length === 0;
	}

	/** A purchase's row, from the page's template: "Refund" asks before it refunds. */
	function purchaseRow(purchase: Purchase): HTMLElement {
		const template = part<HTMLTemplateElement>("purchase-row").content.firstElementChild;
		const row = template?.cloneNode(true) as HTMLElement;
		const slot = <T extends HTMLElement = HTMLElement>(name: string) =>
			row.querySelector(`[data-row="${name}"]`) as T;
		const refund = slot<HTMLButtonElement>("refund");
		const confirm = slot("confirm");
		const yes = slot<HTMLButtonElement>("yes");
		slot("label").textContent = `${purchase.day}: ${purchase.days} days`;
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
		part("number").textContent = shown ? number : `••••• ••••• ••••• ••••• ${number.slice(-5)}`;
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

	create.addEventListener("click", async () => {
		if (busy) return;
		busy = true;
		working(create, true);
		checking.hidden = false;
		showError(null);
		try {
			const opened = parseAccountNumber(
				await api.openAccount(await solveAltcha(await api.challenge())),
			);
			if (!opened) throw new AccountError("unexpected");
			remember(opened);
			showAccount(opened, true);
		} catch (err) {
			showError(messageFor(err));
		} finally {
			busy = false;
			working(create, false);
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

	/** The total follows the field, and the buttons are disabled for a number it can't buy. */
	function paintMonths() {
		const chosen = chosenMonths(months.value);
		for (const button of payButtons) button.disabled = busy || chosen === null;
		cardContinue.disabled = busy || chosen === null;
		paintWhere();
		part("months-error").hidden = chosen !== null;
		const total = part("total");
		total.hidden = chosen === null;
		if (chosen !== null) total.textContent = totalFor(chosen);
	}
	months.addEventListener("input", paintMonths);
	for (const shortcut of document.querySelectorAll<HTMLButtonElement>("[data-months]")) {
		shortcut.addEventListener("click", () => {
			months.value = shortcut.dataset.months ?? "";
			paintMonths();
		});
	}

	/** The location step: a province only where one is needed, and Continue once it's answered. */
	function paintWhere() {
		const provinces = PROVINCES[countrySelect.value];
		provinceField.hidden = !provinces;
		const answered = !!countrySelect.value && (!provinces || !!provinceSelect.value);
		whereContinue.disabled = busy || chosenMonths(months.value) === null || !answered;
	}
	countrySelect.addEventListener("change", () => {
		provinceSelect.length = 1;
		for (const { code, name } of PROVINCES[countrySelect.value] ?? [])
			provinceSelect.add(new Option(name, code));
		paintWhere();
	});
	provinceSelect.addEventListener("change", paintWhere);
	part("where-cancel").addEventListener("click", () => {
		coin = null;
		where.hidden = true;
	});
	whereContinue.addEventListener("click", () => {
		if (!coin) return;
		const province = PROVINCES[countrySelect.value] ? provinceSelect.value : undefined;
		void checkout(coin, whereContinue, { country: countrySelect.value, province });
	});

	/** Checkout by card or crypto: the processor's page, with the paid time remembered for the paid
	 * page to tell when the new time lands. */
	async function checkout(
		method: PaymentMethod,
		button: HTMLButtonElement,
		at?: Where,
		renew?: boolean,
	) {
		const chosen = chosenMonths(months.value);
		if (busy || !number || chosen === null) return;
		busy = true;
		working(button, true);
		paintMonths();
		showError(null);
		try {
			const url = await api.checkout(
				number,
				chosen,
				await solveAltcha(await api.challenge()),
				method,
				at,
				renew,
			);
			if (!url.startsWith("https://")) throw new AccountError("unexpected");
			sessionStorage.setItem(PAID_THROUGH_KEY, String(paidThrough));
			location.assign(url);
		} catch (err) {
			showError(messageFor(err));
			busy = false;
			working(button, false);
			paintMonths();
		}
	}
	for (const button of payButtons) {
		const method = button.dataset.pay as PaymentMethod;
		button.addEventListener("click", () => {
			if (method === "card") {
				// Auto-renew is offered here only while it's off.
				if (renewal.state !== "off") return void checkout(method, button);
				coin = null;
				where.hidden = true;
				cardRenew.setAttribute("aria-checked", "false");
				cardStep.hidden = false;
				cardRenew.focus();
				return;
			}
			cardStep.hidden = true;
			coin = method;
			whereContinue.textContent = `Continue to ${button.textContent?.trim()}`;
			where.hidden = false;
			paintWhere();
			countrySelect.focus();
		});
	}

	cardRenew.addEventListener("click", () => {
		const on = cardRenew.getAttribute("aria-checked") === "true";
		cardRenew.setAttribute("aria-checked", on ? "false" : "true");
	});
	cardContinue.addEventListener("click", () => {
		const renew = cardRenew.getAttribute("aria-checked") === "true";
		void checkout("card", cardContinue, undefined, renew);
	});
	part("card-cancel").addEventListener("click", () => {
		cardStep.hidden = true;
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
		for (const button of payButtons) working(button, false);
		working(whereContinue, false);
		working(cardContinue, false);
		paintMonths();
		working(create, false);
		working(renewalSwitch, false);
		working(renewalSave, false);
		working(renewalReplace, false);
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

	const arrived = takeNumberFromUrl();
	const known = rememberedNumber();
	if (arrived && arrived !== known) showConfirm(arrived);
	else if (known) showAccount(known, false);
	else showStart();
}
