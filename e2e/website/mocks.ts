// Billing, the mailbox and Stripe, faked inside the browser for the account page's specs. Every
// request the page makes is recorded, so a spec can check what left it and where the number went.

import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { BrowserContext, Request, Route } from "@playwright/test";

const fromWebsite = createRequire(path.resolve("website/package.json"));
const load = (id: string) => import(pathToFileURL(fromWebsite.resolve(id)).href);

/** A real challenge the page's solver answers at once: the counter is 2. */
async function cheapChallenge(): Promise<unknown> {
	const { createChallenge } = await load("altcha-lib");
	const { deriveKey } = await load("altcha-lib/algorithms/pbkdf2");
	return createChallenge({
		algorithm: "PBKDF2/SHA-256",
		cost: 1,
		counter: 2,
		deriveKey,
		hmacSignatureSecret: "test-only",
	});
}

export interface Reply {
	code: number;
	body: unknown;
}

export interface Services {
	/** Every request the page sent anywhere, the page's own server included. */
	all: string[];
	/** Requests to billing, the mailbox and Stripe, with their headers and bodies. */
	calls: { method: string; url: string; headers: Record<string, string>; body: string | null }[];
	account: () => Reply | Promise<Reply>;
	status: () => Reply | Promise<Reply>;
	checkout: () => Reply | Promise<Reply>;
	purchases: () => Reply | Promise<Reply>;
	agree: () => Reply | Promise<Reply>;
	refund: () => Reply | Promise<Reply>;
	remove: () => Reply | Promise<Reply>;
	/** A code from a Monero payment made by hand, and what one would cost. */
	redeem: () => Reply | Promise<Reply>;
	moneroQuote: () => Reply | Promise<Reply>;
	/** Auto-renew: where it stands, switching it on (a setup Checkout), the months, off. */
	renewal: () => Reply | Promise<Reply>;
	renewalStart: () => Reply | Promise<Reply>;
	renewalMonths: () => Reply | Promise<Reply>;
	renewalStop: () => Reply | Promise<Reply>;
}

/** What billing says of an account that agreed to the terms. */
export const AGREED = { version: "2026-10-01", day: "2026-10-01" };

const STRIPE = "https://checkout.stripe.com/c/pay/test";

export async function mockServices(context: BrowserContext, number: string): Promise<Services> {
	const services: Services = {
		all: [],
		calls: [],
		account: () => ({ code: 200, body: { number } }),
		status: () => ({ code: 403, body: { error: "account_unknown" } }),
		checkout: () => ({ code: 200, body: { url: STRIPE } }),
		purchases: () => ({ code: 200, body: { purchases: [], history: [], agreement: AGREED } }),
		agree: () => ({ code: 200, body: { agreed: true } }),
		refund: () => ({ code: 404, body: { error: "nothing_to_refund" } }),
		remove: () => ({ code: 200, body: { deleted: true } }),
		redeem: () => ({ code: 404, body: { error: "code_unknown" } }),
		moneroQuote: () => ({
			code: 200,
			body: { amount: 1200, tax: 0, total: 1200, currency: "usd", rate: 375.42, xmr: "0.0320" },
		}),
		renewal: () => ({ code: 200, body: { state: "off" } }),
		renewalStart: () => ({ code: 200, body: { url: STRIPE } }),
		renewalMonths: () => ({ code: 200, body: { months: 12 } }),
		renewalStop: () => ({ code: 200, body: { stopped: true } }),
	};
	context.on("request", (req) => services.all.push(req.url()));

	const reply = async (route: Route, req: Request, out: Reply) => {
		const cors = {
			"access-control-allow-origin": req.headers().origin ?? "*",
			"access-control-allow-headers": "content-type, x-bramble-account",
			"access-control-allow-methods": "GET, POST, OPTIONS",
		};
		if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
		services.calls.push({
			method: req.method(),
			url: req.url(),
			headers: req.headers(),
			body: req.postData(),
		});
		await route.fulfill({
			status: out.code,
			headers: { ...cors, "content-type": "application/json" },
			body: JSON.stringify(out.body),
		});
	};

	// The real services, refused: a page that called them would be opening and charging real accounts.
	await context.route(/^https:\/\/(billing|mailbox)\.bramble\.sh\//, (route) => route.abort());
	await context.route("https://billing-sandbox.bramble.sh/**", async (route, req) => {
		const { pathname } = new URL(req.url());
		const out: Reply =
			pathname === "/v1/challenge"
				? { code: 200, body: await cheapChallenge() }
				: pathname === "/v1/accounts"
					? await services.account()
					: pathname === "/v1/accounts/delete"
						? await services.remove()
						: pathname === "/v1/checkout"
							? await services.checkout()
							: pathname === "/v1/redeem"
								? await services.redeem()
								: pathname === "/v1/monero/quote"
									? await services.moneroQuote()
									: pathname === "/v1/purchases"
										? await services.purchases()
										: pathname === "/v1/terms/agree"
											? await services.agree()
											: pathname === "/v1/refunds"
												? await services.refund()
												: pathname === "/v1/renewal"
													? await services.renewal()
													: pathname === "/v1/renewal/start"
														? await services.renewalStart()
														: pathname === "/v1/renewal/months"
															? await services.renewalMonths()
															: pathname === "/v1/renewal/stop"
																? await services.renewalStop()
																: { code: 404, body: { error: "not_found" } };
		await reply(route, req, out);
	});
	await context.route("https://mailbox-sandbox.bramble.sh/**", async (route, req) =>
		reply(route, req, await services.status()),
	);
	await context.route("https://checkout.stripe.com/**", (route) =>
		route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Stripe test checkout</h1>" }),
	);
	return services;
}
