import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Locator, type Page } from "@playwright/test";
import {
	APPROVE,
	APPROVE_QUESTION,
	answerForHostedRelay,
	createVault,
	enterCode,
	expect,
	gotoSync,
	openInvite,
	PHONE_SIZE,
	shortCodeField,
	test,
	withoutWebRTC,
} from "./fixtures";

// The QR on Add a device's Phone tab holds the short code, with the Bramble logo over its middle
// (docs/short-pairing-code.md). Read here off the screen, by the decoder the Android app scans with,
// and what it says is what the other phone joins with.

const MOBILE_URL = process.env.MOBILE_APP_URL ?? "http://localhost:5199";
const mobileApp = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../clients/mobile");
const jsQR = createRequire(path.join(mobileApp, "package.json"))("jsqr") as (
	pixels: Uint8ClampedArray,
	width: number,
	height: number,
) => { data: string } | null;

/** What a camera pointed at `target` would read. */
async function scan(page: Page, target: Locator): Promise<string | null> {
	const png = (await target.screenshot()).toString("base64");
	const { data, width, height } = await page.evaluate(async (b64) => {
		const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
		const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
		const canvas = new OffscreenCanvas(image.width, image.height);
		const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
		ctx.drawImage(image, 0, 0);
		const pixels = ctx.getImageData(0, 0, image.width, image.height);
		return { data: Array.from(pixels.data), width: image.width, height: image.height };
	}, png);
	return jsQR(new Uint8ClampedArray(data), width, height)?.data ?? null;
}

test("a phone scans the code with the logo in it, and joins", async ({ mobile }) => {
	// The hosted relay, which a short code doesn't name: only then does the logo fit.
	await withoutWebRTC(mobile.page);
	await answerForHostedRelay(mobile);
	await createVault(mobile.page);
	await gotoSync(mobile.page);
	await openInvite(mobile.page);
	await mobile.page.getByRole("button", { name: "Phone", exact: true }).click();
	const dialog = mobile.page.getByRole("dialog");
	await expect(dialog.getByTestId("qr-logo")).toBeVisible();
	const scanned = await scan(mobile.page, dialog);
	expect(scanned).toMatch(/^\d{4}(-\d{4}){3}$/);
	await mobile.page.getByRole("button", { name: "Computer", exact: true }).click();
	await expect(shortCodeField(mobile.page)).toHaveText(scanned as string);

	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({ viewport: PHONE_SIZE });
		const page = await context.newPage();
		await page.goto(MOBILE_URL, { waitUntil: "domcontentloaded" });
		await answerForHostedRelay({ context, page });
		await page.getByRole("button", { name: "Add a vault", exact: true }).click();
		await page.getByRole("button", { name: /^Join a device/ }).click();
		await enterCode(page, scanned as string);
		await expect(mobile.page.getByText(APPROVE_QUESTION)).toBeVisible({ timeout: 90_000 });
		await mobile.page.getByRole("button", { name: APPROVE }).click();
		await expect(page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 90_000,
		});
	} finally {
		await browser.close();
	}
});
