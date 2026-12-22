// The /audit page's "from you": what Bramble kept from donations and mailbox sales, after fees and
// sales tax, as the admin dashboard publishes it once every five days, in whole euros rounded down
// to tens. The page is built with the figure of its day, and the browser asks for a newer one.

import { formatPostDate } from "@site/post-date";

export const KEPT_URL = "https://funds.bramble.sh/kept";

export interface Kept {
	/** The day the figure was taken, YYYY-MM-DD. */
	updated: string;
	eur: number;
}

/** The published figure, or null when it can't be had (not published yet, or unreachable). */
export async function fetchKept(): Promise<Kept | null> {
	try {
		const res = await fetch(KEPT_URL, { signal: AbortSignal.timeout(5000) });
		if (!res.ok) return null;
		const body = (await res.json()) as { updated?: unknown; kept?: { eur?: unknown } };
		const eur = body.kept?.eur;
		const updated = body.updated;
		return typeof eur === "number" &&
			Number.isFinite(eur) &&
			eur >= 0 &&
			typeof updated === "string" &&
			/^\d{4}-\d{2}-\d{2}$/.test(updated)
			? { updated, eur }
			: null;
	} catch {
		return null;
	}
}

export const eur = (n: number) => `€${n.toLocaleString("en")}`;
/** `n` as a share of `goal`, for a bar's width. */
export const pct = (n: number, goal: number) => `${Math.min(100, (n / goal) * 100).toFixed(1)}%`;
export const day = (updated: string) => formatPostDate(new Date(`${updated}T00:00:00Z`));

function part(name: string): HTMLElement | null {
	return document.querySelector<HTMLElement>(`[data-audit="${name}"]`);
}

/** Puts a newer figure than the one the page was built with on the page. */
export async function start(): Promise<void> {
	const card = part("card");
	if (!card) return;
	const goal = Number(card.dataset.goal);
	const pledge = Number(card.dataset.pledge);
	const built = card.dataset.updated ?? "";
	const kept = await fetchKept();
	if (!kept || kept.updated <= built) return;
	const total = part("total");
	const raised = part("raised");
	const bar = part("raised-bar");
	const updated = part("updated");
	if (total) total.textContent = eur(pledge + kept.eur);
	if (raised) raised.textContent = eur(kept.eur);
	if (bar) bar.style.width = pct(kept.eur, goal);
	if (updated) updated.textContent = day(kept.updated);
	for (const shown of ["raised-line", "updated-line"]) {
		const el = part(shown);
		if (el) el.hidden = false;
	}
}
