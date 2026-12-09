import { type Browser, chromium, type Page } from "@playwright/test";
import {
	addLogin,
	createVault,
	enterCode,
	expect,
	gotoSync,
	invite,
	PHONE_SIZE,
	test,
	useLocalRelay,
} from "./fixtures";

// Two devices that both have WebRTC but can't open a connection to each other, as on networks that
// block it with no TURN server to fall back on. They used to retry WebRTC for as long as they ran
// and never paired. Now the pair carries its traffic through the relay, encrypted as ever.

const MOBILE_URL = process.env.MOBILE_APP_URL ?? "http://localhost:5199";

async function openApp(browser: Browser): Promise<Page> {
	const page = await (await browser.newContext({ viewport: PHONE_SIZE })).newPage();
	await page.goto(MOBILE_URL, { waitUntil: "domcontentloaded" });
	await page.locator("#root").waitFor();
	return page;
}

/** WebRTC that is there but can never connect: TURN only, with no TURN server, gathers nothing.
 * Counts the connections the app tries, so the test can tell a fallback from never trying. */
async function withoutDirectPath(page: Page): Promise<void> {
	await page.addInitScript(() => {
		const tries = window as unknown as { rtcTries: number };
		tries.rtcTries = 0;
		const Native = window.RTCPeerConnection;
		window.RTCPeerConnection = class extends Native {
			constructor(config?: RTCConfiguration) {
				// The app's own capability probe passes no config.
				if (config) tries.rtcTries++;
				super({ ...config, iceTransportPolicy: "relay" });
			}
		};
	});
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.locator("#root").waitFor();
}

const rtcTries = (page: Page) =>
	page.evaluate(() => (window as unknown as { rtcTries: number }).rtcTries);

test("two devices that can't connect directly pair and sync through the relay", async () => {
	const browser = await chromium.launch();
	try {
		const inviter = await openApp(browser);
		await withoutDirectPath(inviter);
		// createVault clicks this only if it is already showing, which it isn't straight after a load.
		await inviter.getByRole("button", { name: /Create your vault/i }).click();
		await createVault(inviter);
		await gotoSync(inviter);
		await useLocalRelay(inviter);
		const code = await invite(inviter);

		const joiner = await openApp(browser);
		await withoutDirectPath(joiner);
		await joiner.getByRole("button", { name: /Create your vault/i }).click();
		await joiner.getByRole("button", { name: /Join a device/i }).click();
		await enterCode(joiner, code);
		await expect(inviter.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
		await inviter.getByRole("button", { name: /They match, approve/i }).click();
		await expect(joiner.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 90_000,
		});
		// Back to the list, which Settings doesn't show.
		await inviter.getByRole("button", { name: /Go to vault/i }).click();

		await addLogin(joiner, "From the joiner");
		await expect(inviter.getByText("From the joiner")).toBeVisible({ timeout: 60_000 });
		await addLogin(inviter, "From the inviter");
		await expect(joiner.getByText("From the inviter")).toBeVisible({ timeout: 60_000 });

		// Both tried WebRTC first, so the relay carried this only because WebRTC couldn't.
		expect(await rtcTries(inviter)).toBeGreaterThan(0);
		expect(await rtcTries(joiner)).toBeGreaterThan(0);
	} finally {
		await browser.close();
	}
});
