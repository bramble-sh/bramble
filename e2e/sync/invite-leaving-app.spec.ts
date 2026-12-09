import { type Browser, chromium, type Page } from "@playwright/test";
import {
	createVault,
	enterCode,
	expect,
	gotoSync,
	invite,
	PHONE_SIZE,
	pairingCodeField,
	test,
	useLocalRelay,
	withoutWebRTC,
} from "./fixtures";

// The app invites with its default "Immediately" auto-lock, which locks on every trip to another
// app (#283). With one phone and a laptop, the code has to leave in another app, so copying it must
// not cost the invite. Leaving any other way locks the vault and ends the invite, refusing a device
// that was waiting on the prompt. The inviter goes without WebRTC, as the Linux desktop app does:
// nothing here depends on the transport, and two local browsers often can't reach each other.

const MOBILE_URL = process.env.MOBILE_APP_URL ?? "http://localhost:5199";

async function openApp(browser: Browser): Promise<Page> {
	const page = await (await browser.newContext({ viewport: PHONE_SIZE })).newPage();
	await page.goto(MOBILE_URL, { waitUntil: "domcontentloaded" });
	await page.locator("#root").waitFor();
	return page;
}

/** What the OS reports as the user switches to another app and back: Capacitor's App plugin. */
async function appEvent(page: Page, event: string, data: unknown): Promise<void> {
	await page.evaluate(
		async ([name, payload]) => {
			const app = (window as unknown as { Capacitor: { Plugins: Record<string, unknown> } })
				.Capacitor.Plugins.App as {
				notifyListeners: (event: string, data: unknown) => Promise<void>;
			};
			await app.notifyListeners(name as string, payload);
		},
		[event, data] as const,
	);
}

async function leaveApp(page: Page): Promise<void> {
	await appEvent(page, "appStateChange", { isActive: false });
	await appEvent(page, "pause", {});
}

async function returnToApp(page: Page): Promise<void> {
	await appEvent(page, "resume", {});
	await appEvent(page, "appStateChange", { isActive: true });
}

async function inviterWithCode(browser: Browser): Promise<{ inviter: Page; code: string }> {
	const inviter = await openApp(browser);
	await withoutWebRTC(inviter);
	// createVault clicks this only if it is already showing, which it isn't straight after a load.
	await inviter.getByRole("button", { name: /Create your vault/i }).click();
	await createVault(inviter);
	await gotoSync(inviter);
	await useLocalRelay(inviter);
	return { inviter, code: await invite(inviter) };
}

async function joinerEntering(browser: Browser, code: string): Promise<Page> {
	const joiner = await openApp(browser);
	await joiner.getByRole("button", { name: /Create your vault/i }).click();
	await joiner.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(joiner, code);
	return joiner;
}

test("copying the code keeps the invite open while it goes out in another app", async () => {
	const browser = await chromium.launch();
	try {
		const { inviter, code } = await inviterWithCode(browser);

		await inviter.getByRole("button", { name: "Copy", exact: true }).click();
		await leaveApp(inviter);
		await returnToApp(inviter);
		// Still unlocked, on the same invite.
		await expect(pairingCodeField(inviter)).toHaveValue(code);
		await expect(inviter.getByRole("button", { name: "Unlock Vault" })).toHaveCount(0);

		const joiner = await joinerEntering(browser, code);
		await expect(inviter.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
		await inviter.getByRole("button", { name: /They match, approve/i }).click();
		await expect(joiner.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 90_000,
		});
	} finally {
		await browser.close();
	}
});

test("leaving the app with a device on the prompt refuses it straight away", async () => {
	const browser = await chromium.launch();
	try {
		const { inviter, code } = await inviterWithCode(browser);
		const joiner = await joinerEntering(browser, code);
		await expect(inviter.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });

		await leaveApp(inviter);
		await expect(inviter.getByRole("button", { name: "Unlock Vault" })).toBeVisible();
		// Told now, not when the symbols time out minutes later.
		await expect(joiner.getByText(/didn't confirm this pairing/i)).toBeVisible({
			timeout: 20_000,
		});
	} finally {
		await browser.close();
	}
});
