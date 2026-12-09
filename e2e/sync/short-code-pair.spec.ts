import type { Page } from "@playwright/test";
import { dammDigit } from "../../packages/core/src/sync/short-code";
import { popupUrl } from "../extension/helpers";
import {
	addLogin,
	createVault,
	enterCode,
	expect,
	fullCode,
	gotoSync,
	inviteShort,
	type Peer,
	shortCodeField,
	test,
	useLocalRelay,
} from "./fixtures";

// A computer joins by typing the 16-digit code under the QR (docs/short-pairing-code.md). Only the
// inviter sets the relay: the short code names it after @.

const MISMATCH = "That code didn't work. Check it and try again.";
const WRONG_TRY = "A wrong code was entered on another device.";
const WITHDRAWN = "Too many wrong tries. Scan the QR code, or generate a new code.";

type ExtensionPeer = Peer & { extensionId: string };

/** A vault on `ext` with its detached popup on the vault list, and Sync on the local relay. */
async function inviterReady(ext: ExtensionPeer): Promise<Page> {
	await createVault(ext.page);
	const popup = await ext.context.newPage();
	await popup.goto(`${popupUrl(ext.extensionId)}?detached=1`);
	await expect(popup.getByRole("button", { name: /Add New/i })).toBeVisible();
	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	return popup;
}

/** The code with one secret digit changed and a valid check digit, so only the PAKE can tell. */
function oneDigitOff(short: string): string {
	const [code, relay] = short.split(" @ ");
	const digits = (code ?? "").replaceAll("-", "");
	const changed = `${digits.slice(0, 9)}${(Number(digits[9]) + 1) % 10}${digits.slice(10, 15)}`;
	const groups = `${changed}${dammDigit(changed)}`.match(/\d{4}/g) ?? [];
	return `${groups.join("-")} @ ${relay}`;
}

/** Submit a code the inviter will refuse, and wait for this attempt's own answer. */
async function enterWrongCode(joiner: Page, code: string): Promise<void> {
	await enterCode(joiner, code);
	await expect(joiner.getByText(MISMATCH)).toBeHidden();
	await expect(joiner.getByText(MISMATCH)).toBeVisible({ timeout: 90_000 });
}

async function approve(inviter: Page, joiner: Page): Promise<void> {
	await expect(inviter.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
	await inviter.getByRole("button", { name: /They match, approve/i }).click();
	await expect(joiner.getByRole("heading", { name: "Vault unlocked" })).toBeVisible({
		timeout: 90_000,
	});
}

test("two extension peers pair with the short code", async ({ ext, ext2 }) => {
	const popup = await inviterReady(ext);
	const short = await inviteShort(ext.page);
	await ext2.page.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(ext2.page, short);
	await approve(ext.page, ext2.page);

	const name = `Typed in ${Date.now().toString(36)}`;
	await addLogin(popup, name);
	const other = await ext2.context.newPage();
	await other.goto(`${popupUrl(ext2.extensionId)}?detached=1`);
	await expect(other.getByText(name)).toBeVisible({ timeout: 90_000 });
});

test("a wrong code, then the right one", async ({ ext, ext2 }) => {
	await inviterReady(ext);
	const short = await inviteShort(ext.page);
	await ext2.page.getByRole("button", { name: /Join a device/i }).click();

	await enterWrongCode(ext2.page, oneDigitOff(short));
	await expect(ext.page.getByText(WRONG_TRY)).toBeVisible();
	await expect(shortCodeField(ext.page)).toHaveValue(short);

	await enterCode(ext2.page, short);
	await approve(ext.page, ext2.page);
});

test("five wrong codes withdraw the short code, and the QR's code still pairs", async ({
	ext,
	ext2,
}) => {
	test.setTimeout(300_000);
	await inviterReady(ext);
	const short = await inviteShort(ext.page);
	await ext2.page.getByRole("button", { name: /Join a device/i }).click();

	for (let i = 1; i <= 4; i++) {
		await enterWrongCode(ext2.page, oneDigitOff(short));
		await expect(ext.page.getByText(WRONG_TRY)).toBeVisible();
		await expect(shortCodeField(ext.page)).toBeVisible();
	}
	await enterWrongCode(ext2.page, oneDigitOff(short));
	await expect(ext.page.getByText(WITHDRAWN)).toBeVisible();
	await expect(shortCodeField(ext.page)).toBeHidden();

	await enterCode(ext2.page, await fullCode(ext.page));
	await approve(ext.page, ext2.page);
});
