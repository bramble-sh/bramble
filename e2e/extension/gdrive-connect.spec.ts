import type { Page, Worker } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	backgroundWorker,
	createVault,
	expectUnlocked,
	gotoBackups,
	lock,
	openPopup,
	unlock,
} from "./helpers";

// Google Drive sign-in on Chromium. Google's Desktop app client only redirects to a loopback, and
// Chromium's launchWebAuthFlow can't return to one, so the consent page opens in a tab and the
// background reads the code off the tab's URL when Google sends it to 127.0.0.1, where nothing
// listens. What this proves in a real Chromium: that the background sees that URL at all (the
// page fails to load), checks the state, trades the code with the same redirect and keeps only
// the refresh token, VEK-wrapped, as a gdrive target. Google itself is never reached: the worker's
// tabs.create opens a blank tab and records the consent URL (Playwright's routing doesn't catch a
// tab an extension opens), the test plays Google by sending that tab to the redirect, and the
// token endpoint is a fetch stub in the worker that makes the exchange.

const TOKEN = "https://oauth2.googleapis.com/token";
const ABOUT = "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)";

/** Play Google's token endpoint and its "who is this" answer with fetch stubs in the worker. */
async function fakeGoogle(sw: Worker, account: { status: number; email?: string }) {
	await sw.evaluate(
		([token, about, account]) => {
			const real = (globalThis as unknown as { __realFetch?: typeof fetch }).__realFetch ?? fetch;
			(globalThis as unknown as { __realFetch: typeof fetch }).__realFetch = real;
			const g = globalThis as unknown as { __tokenRequests: string[]; __aboutAuth: string[] };
			g.__tokenRequests = [];
			g.__aboutAuth = [];
			globalThis.fetch = async (input, init) => {
				if (String(input) === token) {
					g.__tokenRequests.push(String(init?.body));
					return Response.json({
						access_token: "AT",
						refresh_token: "e2e-refresh-token",
						expires_in: 3599,
					});
				}
				if (String(input) === about) {
					g.__aboutAuth.push(new Headers(init?.headers).get("Authorization") ?? "");
					return Response.json(
						{ user: { emailAddress: account.email, displayName: "Someone" } },
						{ status: account.status },
					);
				}
				return real(input, init);
			};
		},
		[TOKEN, ABOUT, account] as const,
	);
}

/** Sign in to Google Drive from the background, playing Google: consent, then the redirect. */
async function signIn(
	context: Parameters<Parameters<typeof test>[1]>[0]["context"],
	page: Page,
	sw: Worker,
	targetId?: string,
) {
	await interceptConsentTab(sw);
	const opened = context.waitForEvent("page", (pg) => pg.url() === "about:blank");
	const result = page.evaluate(
		(id) =>
			chrome.runtime.sendMessage({
				type: "BACKUP_OAUTH_CONNECT",
				payload: { providerId: "gdrive", targetId: id },
			}),
		targetId,
	);
	const tab = await opened;
	const authorize = new URL(
		await sw.evaluate(() => {
			const urls = (globalThis as unknown as { __consentUrls: string[] }).__consentUrls;
			return urls[urls.length - 1]!;
		}),
	);
	const back = new URL(authorize.searchParams.get("redirect_uri")!);
	back.searchParams.set("state", authorize.searchParams.get("state")!);
	back.searchParams.set("code", "AUTH-CODE");
	await tab.goto(back.toString()).catch(() => {});
	return { result: await result, authorize, tab };
}

const storedTargets = (sw: Worker) =>
	sw.evaluate(async () => {
		const all = await chrome.storage.local.get(null);
		return Object.entries(all)
			.filter(([k]) => k.startsWith("backup.targets:"))
			.flatMap(([, v]) => v as Record<string, unknown>[]);
	});

/** Swap the worker's tabs.create for one that opens a blank tab and records the URL it was given. */
async function interceptConsentTab(sw: Worker) {
	await sw.evaluate(() => {
		const g = globalThis as unknown as {
			__consentUrls: string[];
			__realCreate?: typeof chrome.tabs.create;
		};
		g.__consentUrls = [];
		g.__realCreate ??= chrome.tabs.create.bind(chrome.tabs);
		const real = g.__realCreate;
		chrome.tabs.create = ((props: chrome.tabs.CreateProperties) => {
			g.__consentUrls.push(props.url ?? "");
			return real({ ...props, url: "about:blank" });
		}) as typeof chrome.tabs.create;
	});
}

test("connects Google Drive by catching the loopback redirect in a tab", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);

	const sw = await backgroundWorker(context);
	await fakeGoogle(sw, { status: 200, email: "alice@example.com" });
	const { result, authorize, tab } = await signIn(context, page, sw);
	expect(result).toMatchObject({ ok: true });

	// The consent request: Desktop client, a loopback redirect, offline access, PKCE.
	expect(authorize.origin + authorize.pathname).toBe(
		"https://accounts.google.com/o/oauth2/v2/auth",
	);
	const p = authorize.searchParams;
	expect(p.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
	expect(p.get("scope")).toBe("https://www.googleapis.com/auth/drive.file");
	expect(p.get("access_type")).toBe("offline");
	expect(p.get("code_challenge_method")).toBe("S256");

	// The exchange: the code, the same redirect, the PKCE verifier. Then Google is asked who
	// signed in, with the access token the exchange returned.
	const { exchanges, about } = await sw.evaluate(() => {
		const g = globalThis as unknown as { __tokenRequests: string[]; __aboutAuth: string[] };
		return { exchanges: g.__tokenRequests, about: g.__aboutAuth };
	});
	const form = new URLSearchParams(exchanges[0]);
	expect(form.get("grant_type")).toBe("authorization_code");
	expect(form.get("code")).toBe("AUTH-CODE");
	expect(form.get("redirect_uri")).toBe(p.get("redirect_uri"));
	expect(form.get("code_verifier")).toBeTruthy();
	expect(form.get("client_secret")).toMatch(/^GOCSPX-/);
	expect(about).toEqual(["Bearer AT"]);

	// The consent tab is gone, and nothing is a target until the account is approved.
	await expect.poll(() => tab.isClosed()).toBe(true);
	expect(await storedTargets(sw)).toEqual([]);
	await gotoBackups(page);
	await expect(page.getByText("Signed in to Google Drive as alice@example.com")).toBeVisible();
	await page.getByRole("button", { name: "Use this account" }).click();
	await expect(page.getByText("Signed in to Google Drive as")).toHaveCount(0);
	await expect(page.getByText("alice@example.com", { exact: true })).toBeVisible();

	// A gdrive target for that account, holding no plaintext token.
	await expect.poll(async () => (await storedTargets(sw)).length).toBe(1);
	const [target] = await storedTargets(sw);
	expect(target).toMatchObject({
		provider: "gdrive",
		providerId: "gdrive",
		account: "alice@example.com",
	});
	expect(JSON.stringify(target)).not.toContain("e2e-refresh-token");
});

test("a sign-in turned down keeps nothing", async ({ context, extensionId }) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	const sw = await backgroundWorker(context);
	await fakeGoogle(sw, { status: 200, email: "mallory@example.com" });
	expect((await signIn(context, page, sw)).result).toMatchObject({ ok: true });

	// Locked, it can't be approved, even by an extension page naming its vault.
	const [pendingKey] = (
		await sw.evaluate(async () => Object.keys(await chrome.storage.session.get(null)))
	).filter((k) => k.startsWith("backup.pendingSignIn:"));
	await lock(page);
	const refused = await page.evaluate(
		(vaultId) =>
			chrome.runtime.sendMessage({ type: "BACKUP_OAUTH_SETTLE", payload: { use: true, vaultId } }),
		pendingKey!.slice("backup.pendingSignIn:".length),
	);
	expect(refused).toMatchObject({ ok: false });
	expect(await storedTargets(sw)).toEqual([]);
	await unlock(page);

	await gotoBackups(page);
	await expect(page.getByText("Signed in to Google Drive as mallory@example.com")).toBeVisible();
	await page.getByRole("button", { name: "Cancel" }).click();
	await expect(page.getByText("Signed in to Google Drive as")).toHaveCount(0);
	expect(await storedTargets(sw)).toEqual([]);
	const session = await sw.evaluate(async () =>
		Object.keys(await chrome.storage.session.get(null)),
	);
	expect(session.filter((k) => k.startsWith("backup.pendingSignIn:"))).toEqual([]);
});

test("a sign-in Google won't name an account for keeps nothing", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	const sw = await backgroundWorker(context);
	await fakeGoogle(sw, { status: 401, email: "alice@example.com" });
	expect((await signIn(context, page, sw)).result).toMatchObject({
		ok: false,
		error: expect.stringMatching(/Couldn't tell which account signed in/),
	});
	await gotoBackups(page);
	await expect(page.getByText("Signed in to Google Drive as")).toHaveCount(0);
	expect(await storedTargets(sw)).toEqual([]);
});

test("a reconnect keeps the old credentials until the new account is approved", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	const sw = await backgroundWorker(context);
	await fakeGoogle(sw, { status: 200, email: "alice@example.com" });
	await signIn(context, page, sw);
	await gotoBackups(page);
	await page.getByRole("button", { name: "Use this account" }).click();
	await expect.poll(async () => (await storedTargets(sw)).length).toBe(1);
	const [before] = await storedTargets(sw);

	// Reconnected to someone else's account: the target is unchanged until that is approved.
	await fakeGoogle(sw, { status: 200, email: "mallory@example.com" });
	await signIn(context, page, sw, before!.id as string);
	expect(await storedTargets(sw)).toEqual([before]);
	await page.reload();
	await expect(page.getByText("Signed in to Google Drive as mallory@example.com")).toBeVisible();
	await page.getByRole("button", { name: "Cancel" }).click();
	await expect(page.getByText("Signed in to Google Drive as")).toHaveCount(0);
	expect(await storedTargets(sw)).toEqual([before]);

	// Approved, it replaces that target's credentials and account, and nothing else.
	await fakeGoogle(sw, { status: 200, email: "alice.new@example.com" });
	await signIn(context, page, sw, before!.id as string);
	await page.reload();
	await page.getByRole("button", { name: "Use this account" }).click();
	await expect
		.poll(async () => (await storedTargets(sw))[0]?.account)
		.toBe("alice.new@example.com");
	const [after] = await storedTargets(sw);
	expect(await storedTargets(sw)).toHaveLength(1);
	expect(after).toMatchObject({ id: before!.id, provider: "gdrive" });
	expect(after!.creds).not.toEqual(before!.creds);
});

test("a closed consent tab cancels the connect and saves nothing", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);

	const sw = await backgroundWorker(context);
	await interceptConsentTab(sw);
	const consent = context.waitForEvent("page", (pg) => pg.url() === "about:blank");
	const result = page.evaluate(() =>
		chrome.runtime.sendMessage({ type: "BACKUP_OAUTH_CONNECT", payload: { providerId: "gdrive" } }),
	);
	await (await consent).close();
	expect(await result).toMatchObject({ ok: false, error: expect.stringMatching(/cancelled/i) });

	const stored = await sw.evaluate(async () => {
		const all = await chrome.storage.local.get(null);
		return Object.entries(all).filter(([k]) => k.startsWith("backup.targets:"));
	});
	expect(stored.flatMap(([, v]) => v as unknown[])).toHaveLength(0);
});

test("the Google Drive tile offers one-click sign-in", async ({ context, extensionId }) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	await gotoBackups(page);
	await page.getByRole("button", { name: /Google Drive/ }).click();
	await expect(page.getByRole("button", { name: "Connect Google Drive" })).toBeEnabled();
	await expect(page.getByText(/its own Google Drive folder/)).toBeVisible();
});
