// A purchase's confirmation: a page the buyer keeps, made here from what billing lists, so nothing
// new is stored. It never holds the account number: whoever has that has the account.

import { SITE } from "@site/consts";
import type { Agreement, PastPurchase } from "./api";

const SELLER = [
	"Webvana Inc., carrying on business as Bramble",
	"9-448 Gibraltar Dr, Mississauga, ON L5T 2N8, Canada",
	SITE.contactEmail,
];

const escapeHtml = (text: string) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** bramble.sh/terms as it stands: its text, and its effective date, which names the version. Throws
 * when the page can't be read. */
export async function currentTerms(): Promise<{ article: Element; effective: string }> {
	const res = await fetch("/terms");
	if (!res.ok) throw new Error(`terms answered ${res.status}`);
	const page = new DOMParser().parseFromString(await res.text(), "text/html");
	const article = page.querySelector("article");
	const effective = page.getElementById("terms-effective")?.getAttribute("datetime");
	if (!article || !effective) throw new Error("no terms on the page");
	return { article, effective };
}

/** The terms a purchase was made under, or null when it was made before them. Paying agrees to them;
 * a renewal charges itself, so it needs an agreement from before it. */
export async function termsFor(
	{ day, renewal }: PastPurchase,
	agreement: Agreement | null,
): Promise<string | null> {
	const { article, effective } = await currentTerms();
	if (day < effective || (renewal && !(agreement && agreement.day <= day))) return null;
	for (const el of article.querySelectorAll(".heading-anchor, #terms-effective")) el.remove();
	for (const link of article.querySelectorAll("a"))
		link.href = new URL(link.getAttribute("href") ?? "", `${SITE.url}/terms`).href;
	return `<h2>Bramble Mailbox Terms of Service</h2><p>Effective ${effective}</p>${article.innerHTML}`;
}

/** The whole file. `terms` is the site's own HTML. */
export function confirmationPage(purchase: PastPurchase, terms: string | null): string {
	const currency = purchase.currency.toUpperCase();
	const money = (cents: number) =>
		`${currency} ${new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "narrowSymbol" }).format(cents / 100)}`;
	const rows = [
		["Date", purchase.day],
		[
			"Bought",
			`Bramble Mailbox, ${purchase.days} days${purchase.renewal ? " (auto-renewal)" : ""}`,
		],
		["Price", money(purchase.amount - purchase.tax)],
		["Tax", money(purchase.tax)],
		["Total paid", money(purchase.amount)],
		...(purchase.refunded ? [["Status", "Refunded"]] : []),
		["Reference", purchase.id],
	];
	return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bramble Mailbox purchase, ${escapeHtml(purchase.day)}</title>
<style>
body { max-width: 44rem; margin: 3rem auto; padding: 0 1.25rem; font: 16px/1.6 system-ui, sans-serif; color: #15191e; background: #fff; }
h1, h2 { line-height: 1.3; }
h2 { margin-top: 2rem; font-size: 1.15rem; }
th { padding: 0.25rem 2rem 0.25rem 0; text-align: left; vertical-align: top; }
td { overflow-wrap: anywhere; }
.clauses { list-style: none; }
</style>
<h1>Purchase confirmation</h1>
<table>
${rows.map(([name, value]) => `<tr><th scope="row">${name}</th><td>${escapeHtml(value ?? "")}</td></tr>`).join("\n")}
</table>
<h2>Sold by</h2>
<p>${SELLER.map(escapeHtml).join("<br>")}</p>
<h2>Cancelling and refunds</h2>
<p>You can cancel within 14 days of buying, for any reason: choose Refund at ${SITE.domain}/account, or email ${SITE.contactEmail}. The refund is less the days since you bought it, or for a renewal, the days since its time began. The months you bought don't renew unless auto-renew is on, and you can turn it off at ${SITE.domain}/account.</p>
${terms ?? ""}
</html>
`;
}

export async function downloadConfirmation(
	purchase: PastPurchase,
	agreement: Agreement | null,
): Promise<void> {
	const page = confirmationPage(purchase, await termsFor(purchase, agreement));
	const url = URL.createObjectURL(new Blob([page], { type: "text/html" }));
	const link = document.createElement("a");
	link.href = url;
	link.download = `bramble-mailbox-purchase-${purchase.day}.html`;
	link.click();
	// Safari reads the file after the click returns.
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
