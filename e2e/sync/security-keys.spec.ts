import type { Page } from "@playwright/test";
import {
	addTapToUnlockKey,
	addVirtualAuthenticator,
	enableSecurityKeySync,
	expectUnlocked,
	lock,
	openPopup,
	popupUrl,
} from "../extension/helpers";
import {
	createVault,
	enterCode,
	expect,
	expectPaired,
	gotoSync,
	invite,
	PW,
	test,
	useLocalRelay,
} from "./fixtures";

// A security key added on one device unlocks on every device of the group: its slot travels as a
// synced setting and each device writes it into its own file. Unit tests pin the records and the
// reconcile (vault/unlock-keys.test.ts, hooks/useVault.unlockKeys.test.tsx); only this proves a key
// crosses a real pairing, is asked for there, and that removing it reaches the other device.
//
// Chrome's virtual authenticator can't move a credential's PRF secret to another authenticator
// (the CDP credential carries no hmac-secret key), so the second browser's tap is answered without
// one and that unlock can't complete here. What it can show is that the second browser asked for
// the synced credential and the key signed for it. The unlock itself is a device check with one
// real key (docs/security-key-sync.md, "Measure first").

/** The Tap to unlock list on Settings > Security. */
async function gotoTapToUnlock(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Settings" }).click();
	await page.getByRole("button", { name: "Security", exact: true }).click();
}

const keyRow = (page: Page, name: string) => page.getByRole("listitem").filter({ hasText: name });

test("a key added on one browser unlocks the other, and removing it removes it there", async ({
	ext,
	ext2,
}) => {
	await createVault(ext.page);
	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	const code = await invite(ext.page);
	await ext2.page.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(ext2.page, code);
	await expect(ext.page.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
	await ext.page.getByRole("button", { name: /They match, approve/i }).click();
	await expect(ext2.page.getByRole("heading", { name: "Vault unlocked" })).toBeVisible({
		timeout: 90_000,
	});
	await expectPaired(ext.page, 2);
	// The flag ships off; the windows opened below read it on.
	await enableSecurityKeySync(ext.page);
	await enableSecurityKeySync(ext2.page);

	// Added on the first browser, with a key it reaches over USB.
	const first = await ext.context.newPage();
	const key = await addVirtualAuthenticator(first, { hasPrf: true, transport: "usb" });
	await openPopup(first, ext.extensionId, { detached: true });
	await expectUnlocked(first);
	await addTapToUnlockKey(first, "Security key", "Shared YubiKey", PW);
	await expect(keyRow(first, "Shared YubiKey")).toContainText("all your devices");

	// The second browser lists it, says where it came from, and holds it in its own file.
	const second = await ext2.context.newPage();
	const sameKey = await addVirtualAuthenticator(second, { hasPrf: true, transport: "usb" });
	await openPopup(second, ext2.extensionId, { detached: true });
	await expectUnlocked(second);
	await gotoTapToUnlock(second);
	await expect(keyRow(second, "Shared YubiKey")).toContainText("all your devices", {
		timeout: 90_000,
	});
	await expect(keyRow(second, "Shared YubiKey")).toContainText(/Added on /);

	// The same physical key, plugged into the second computer: its credential, as the key holds it.
	const { credentials } = await key.cdp.send("WebAuthn.getCredentials", {
		authenticatorId: key.authenticatorId,
	});
	expect(credentials).toHaveLength(1);
	await sameKey.cdp.send("WebAuthn.addCredential", {
		authenticatorId: sameKey.authenticatorId,
		credential: credentials[0]!,
	});
	const signCount = async () =>
		(
			await sameKey.cdp.send("WebAuthn.getCredentials", {
				authenticatorId: sameKey.authenticatorId,
			})
		).credentials[0]!.signCount;
	const before = await signCount();
	await lock(second);
	await second.getByRole("button", { name: /Tap to unlock/i }).click();
	await expect.poll(signCount).toBe(before + 1);
	await second.getByLabel("Master password", { exact: true }).fill(PW);
	await second.getByRole("button", { name: "Unlock with master password" }).click();
	await expectUnlocked(second);

	// Removed on the second browser: gone from the first.
	await gotoTapToUnlock(second);
	await second.getByRole("button", { name: "Remove Shared YubiKey" }).click();
	await second.getByRole("button", { name: "Remove from all devices" }).click();
	await expect(keyRow(second, "Shared YubiKey")).toHaveCount(0);
	await expect(keyRow(first, "Shared YubiKey")).toHaveCount(0, { timeout: 90_000 });
});
