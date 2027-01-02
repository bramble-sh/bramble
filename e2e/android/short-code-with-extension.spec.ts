import { rmSync } from "node:fs";
import type { Page } from "@playwright/test";
import { launchPeerBrowser } from "../extension/fixtures";
import { optionsUrl, popupUrl, STRONG_PW } from "../extension/helpers";
import {
	APPROVE,
	APPROVE_QUESTION,
	addLogin,
	createVault,
	enterCode,
	gotoSync,
	inviteShort,
	useLocalRelay,
} from "../sync/fixtures";
import { adbReverse, deleteActiveVault, expect, test, toAddVault, toCreateForm } from "./fixtures";

// The short code (docs/short-pairing-code.md) with the app on a real device, both ways round: the
// inviter seals the full code to the joiner's ML-KEM key, so each direction runs a different half
// of the seal in the Android native core. Same environment as pair-with-extension.spec.ts (adb
// reverse to this machine's relay, a LAN route for WebRTC). This MUTATES the device: each case
// makes a vault there and deletes it again.

test.use({ actionTimeout: 60_000 });

async function launchExtension() {
	const peer = await launchPeerBrowser();
	const page = await peer.context.newPage();
	await page.goto(optionsUrl(peer.extensionId));
	await page.locator("#root").waitFor();
	return { ...peer, page };
}

/** Both screens show the same numbers, and the inviter approves. */
async function approveMatching(inviter: Page, joiner: Page): Promise<void> {
	const joinerSas = joiner.locator(".font-mono.tabular-nums");
	await expect(joinerSas).toBeVisible({ timeout: 90_000 });
	await expect(inviter.getByText(APPROVE_QUESTION)).toBeVisible({ timeout: 90_000 });
	const inviterSas = inviter.locator(".font-mono.tabular-nums");
	await expect(inviterSas).toHaveText(/^\d{4} \d{4} \d{4}$/);
	expect(await inviterSas.textContent()).toBe(await joinerSas.textContent());
	await inviter.getByRole("button", { name: APPROVE }).click();
}

test("the device invites and the extension types the short code", async ({ page: device }) => {
	test.setTimeout(300_000);
	const stopReverse = adbReverse(7400);
	const joiner = await launchExtension();
	let created = false;
	try {
		await toCreateForm(device);
		await device.getByLabel("Vault name").fill(`e2e-short-${Date.now().toString(36)}`);
		await device.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
		await device.getByLabel("Confirm master password").fill(STRONG_PW);
		await device.getByRole("button", { name: "Create vault", exact: true }).click();
		await device.getByRole("button", { name: /I've saved it/i }).click();
		await expect(device.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 60_000,
		});
		created = true;
		const NAME = `e2e-${Date.now().toString(36)}`;
		await addLogin(device, NAME);

		await gotoSync(device);
		await useLocalRelay(device);
		const short = await inviteShort(device);
		await joiner.page.getByRole("button", { name: /Join a device/i }).click();
		await enterCode(joiner.page, short);
		await approveMatching(device, joiner.page);

		const popup = await joiner.context.newPage();
		await popup.goto(popupUrl(joiner.extensionId));
		await expect(popup.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 90_000,
		});
		await expect(popup.getByText(NAME)).toBeVisible({ timeout: 90_000 });
	} finally {
		if (created) await deleteActiveVault(device, STRONG_PW);
		await joiner.context.close();
		rmSync(joiner.profileDir, { recursive: true, force: true });
		stopReverse();
	}
});

test("the extension invites and the device types the short code", async ({ page: device }) => {
	test.setTimeout(300_000);
	const stopReverse = adbReverse(7400);
	const inviter = await launchExtension();
	let joined = false;
	try {
		await createVault(inviter.page, STRONG_PW);
		await inviter.page.goto(popupUrl(inviter.extensionId));
		const NAME = `e2e-${Date.now().toString(36)}`;
		await addLogin(inviter.page, NAME);
		await gotoSync(inviter.page);
		await useLocalRelay(inviter.page);
		const short = await inviteShort(inviter.page);

		await toAddVault(device);
		await device.getByRole("button", { name: /Join a device/i }).click();
		await enterCode(device, short);
		await approveMatching(inviter.page, device);

		await expect(device.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 90_000,
		});
		joined = true;
		await expect(device.getByText(NAME)).toBeVisible({ timeout: 90_000 });
	} finally {
		if (joined) await deleteActiveVault(device, STRONG_PW);
		await inviter.context.close();
		rmSync(inviter.profileDir, { recursive: true, force: true });
		stopReverse();
	}
});
