import { expect, test } from "./fixtures";
import {
	addTapToUnlockKey,
	addVirtualAuthenticator,
	backgroundWorker,
	createVault,
	disableSecurityKeySync,
	expectUnlocked,
	gotoSync,
	lock,
	openPopup,
	STRONG_PW,
	turnOffMasterPassword,
} from "./helpers";

// Tap to unlock (github issue #67), driven through the real Settings and unlock UI against a CDP
// virtual authenticator. Everything below was previously provable only by hand on real hardware,
// including two failures a human can barely reproduce on purpose. See docs/security-keys.md.
//
// Each opens the pop-out window, where every browser and OS runs the ceremony in place. From the
// attached popup, Chromium on Linux (where CI runs) hands it to a new window first (#281), and the
// virtual authenticator lives on this page. Where it runs is useWebauthnHandoff.test.tsx's job.

test("register a platform key, then unlock with it instead of the password", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: true });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "This device", "Test Touch ID");
	await expect(popup.getByText("Test Touch ID")).toBeVisible();

	await lock(popup);
	await popup.getByRole("button", { name: /Tap to unlock/i }).click();
	await expectUnlocked(popup);
});

test("a key from before keys had an rpID of their own still unlocks, and is added again", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	// The key an older version added: the same ceremony, under bramble.sh.
	await popup.addInitScript(() => {
		const create = navigator.credentials.create.bind(navigator.credentials);
		navigator.credentials.create = (options) => {
			const rp = options?.publicKey?.rp;
			if (rp && sessionStorage.getItem("older-version")) rp.id = "bramble.sh";
			return create(options);
		};
	});
	await addVirtualAuthenticator(popup, { hasPrf: true });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);
	await popup.evaluate(() => sessionStorage.setItem("older-version", "1"));
	await addTapToUnlockKey(popup, "This device", "Laptop");
	await expect(popup.getByText("Laptop")).toBeVisible();
	const rpIds = () =>
		popup.evaluate(async () => {
			const { "pref.securityKeyLabels": labels } =
				await chrome.storage.local.get("pref.securityKeyLabels");
			return Object.values(labels as Record<string, { rpId?: string }>).map((l) => l.rpId);
		});
	await popup.evaluate(async () => {
		sessionStorage.removeItem("older-version");
		const pref = "pref.securityKeyLabels";
		const labels = (await chrome.storage.local.get(pref))[pref] as Record<string, object>;
		const older = Object.entries(labels).map(([id, l]) => [id, { ...l, rpId: "bramble.sh" }]);
		await chrome.storage.local.set({ [pref]: Object.fromEntries(older) });
	});

	await popup.reload();
	await lock(popup);
	await popup.getByRole("button", { name: /Tap to unlock/i }).click();
	await expectUnlocked(popup);

	await popup.getByRole("button", { name: "Settings" }).click();
	await popup.getByRole("button", { name: "Security", exact: true }).click();
	await popup.getByRole("button", { name: "Add again" }).click();
	const dialog = popup.getByRole("dialog");
	await dialog.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
	await dialog.getByRole("button", { name: "This device", exact: true }).click();
	await expect.poll(rpIds).toEqual(["unlock.bramble.sh"]);
	await expect(popup.getByText(/^Older key\./)).toHaveCount(0);
	await expect(popup.getByRole("button", { name: "Remove Laptop" })).toHaveCount(1);

	await lock(popup);
	await popup.getByRole("button", { name: /Tap to unlock/i }).click();
	await expectUnlocked(popup);
});

test("a provider without PRF is refused, and leaves no key behind", async ({
	context,
	extensionId,
}) => {
	// What a real user does by picking their browser's own passkey store over iCloud Keychain:
	// the credential is created and user-verified, then no secret comes back. Persisting a slot
	// here would leave an unlock method that can never work.
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: false });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "This device", "Doomed key");
	await expect(popup.getByText(/can't unlock your vault/i)).toBeVisible();
	await expect(popup.getByText("Doomed key")).toHaveCount(0);
});

for (const travels of [false, true]) {
	test(`a security key registers and unlocks, ${travels ? "under the shared rpID once keys travel" : "under the implicit rpID while keys don't travel"}`, async ({
		context,
		extensionId,
	}) => {
		// With securityKeySync on, security keys move from Chrome's implicit extension-id rpID to
		// the shared one, where every other device asks, so their slots can travel; off, they stay where
		// they were (docs/security-key-sync.md). The label records the rpID where there is one, and
		// whether a roaming authenticator answered.
		const setup = await context.newPage();
		await createVault(setup, extensionId);
		if (!travels) await disableSecurityKeySync(setup);

		const popup = await context.newPage();
		await addVirtualAuthenticator(popup, { hasPrf: true, transport: "usb" });
		await openPopup(popup, extensionId, { detached: true });
		await expectUnlocked(popup);

		await addTapToUnlockKey(popup, "Security key", "Test YubiKey");
		await expect(popup.getByText("Test YubiKey")).toBeVisible();
		const labels = (await popup.evaluate(
			async () =>
				(
					await chrome.storage.local.get("pref.securityKeyLabels")
				)["pref.securityKeyLabels"],
		)) as Record<string, { rpId?: string; roaming?: boolean }>;
		const [label] = Object.values(labels);
		expect(label?.roaming).toBe(true);
		expect(label?.rpId).toBe(travels ? "unlock.bramble.sh" : undefined);

		await lock(popup);
		await popup.getByRole("button", { name: /Tap to unlock/i }).click();
		await expectUnlocked(popup);
	});
}

test("a security key is added with its PIN and unlocks asking for it again", async ({
	context,
	extensionId,
}) => {
	// A key returns a different secret with and without its PIN, so a new key is added with it and
	// its label records that; unlock then asks the same way (useVault.webauthnUv.test.tsx pins the
	// request). The virtual key verifies the user the way a key with a PIN does. See
	// docs/security-keys-desktop-firefox.md, "Keys use their PIN".
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: true, transport: "usb" });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "Security key", "PIN YubiKey");
	await expect(popup.getByText("PIN YubiKey")).toBeVisible();
	const labels = await popup.evaluate(
		async () =>
			(await chrome.storage.local.get("pref.securityKeyLabels"))["pref.securityKeyLabels"],
	);
	expect(Object.values(labels as object)).toEqual([
		expect.objectContaining({ label: "PIN YubiKey", kind: "securityKey", uv: true }),
	]);

	await lock(popup);
	await popup.getByRole("button", { name: /Tap to unlock/i }).click();
	await expectUnlocked(popup);
});

test("the same security key is not added twice", async ({ context, extensionId }) => {
	// The vault's own keys go with every add as excludeCredentials: Chrome refuses a key that holds
	// one, and the screen says so rather than listing the key twice.
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: true, transport: "usb" });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "Security key", "Spare key");
	await expect(popup.getByText("Spare key")).toBeVisible();
	await popup.getByRole("button", { name: "Add", exact: true }).click();
	await popup.getByLabel(/Name this key/i).fill("Spare key again");
	await popup.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
	await popup.getByRole("button", { name: "Security key", exact: true }).click();

	await expect(popup.getByText("This key is already added.")).toBeVisible();
	await expect(popup.getByText("Spare key again")).toHaveCount(0);
	const labels = await popup.evaluate(
		async () =>
			(await chrome.storage.local.get("pref.securityKeyLabels"))["pref.securityKeyLabels"],
	);
	expect(Object.keys(labels as object)).toHaveLength(1);
});

test("a vault with both kinds of key unlocks with the security key alone", async ({
	context,
	extensionId,
}) => {
	// Both kinds now live under the shared rpID, so one prompt offers both. Taking the platform
	// authenticator away leaves only the security key to answer. Chrome's older keys, under the
	// implicit rpID, still need the second try; e2e can't make one, so useVault.unlockKeys.test.tsx
	// covers that order.
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	const platform = await addVirtualAuthenticator(popup, { hasPrf: true, transport: "internal" });
	await addVirtualAuthenticator(popup, { hasPrf: true, transport: "usb" });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "This device", "Platform key");
	await expect(popup.getByText("Platform key")).toBeVisible();
	await addTapToUnlockKey(popup, "Security key", "Roaming key");
	await expect(popup.getByText("Roaming key")).toBeVisible();

	// The platform credential is gone; only the security key can answer now.
	await platform.remove();

	await lock(popup);
	await popup.getByRole("button", { name: /Tap to unlock/i }).click();
	await expectUnlocked(popup);
});

test("tapping a key that is not the vault's first still unlocks in one prompt", async ({
	context,
	extensionId,
}) => {
	// Every key has its own PRF salt. Unlock used to send only the first slot's salt, so tapping
	// any other key returned the wrong secret and cost a second prompt. Removing the first key's
	// credential makes the second one the only possible answer. It goes before the second add: an
	// authenticator that still held it would be refused as a key the vault already has.
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	const { authenticatorId, cdp } = await addVirtualAuthenticator(popup, { hasPrf: true });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "This device", "First key");
	await expect(popup.getByText("First key")).toBeVisible();
	const [first] = (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials;
	await cdp.send("WebAuthn.removeCredential", {
		authenticatorId,
		credentialId: first!.credentialId,
	});
	await addTapToUnlockKey(popup, "This device", "Second key");
	await expect(popup.getByText("Second key")).toBeVisible();

	await lock(popup);
	// Count prompts, not CTAP traffic: Chrome probes silently before asserting against a list.
	await popup.evaluate(() => {
		const get = navigator.credentials.get.bind(navigator.credentials);
		(window as unknown as { prompts: number }).prompts = 0;
		navigator.credentials.get = (opts) => {
			(window as unknown as { prompts: number }).prompts++;
			return get(opts);
		};
	});
	await popup.getByRole("button", { name: /Tap to unlock/i }).click();
	await expectUnlocked(popup);
	expect(await popup.evaluate(() => (window as unknown as { prompts: number }).prompts)).toBe(1);
});

test("a key-only vault can confirm a sensitive action with its platform key", async ({
	context,
	extensionId,
}) => {
	// With the master password off, resetting the recovery code is authorized by a key tap.
	// Platform keys live under the shared rpID, so that tap must ask there, as unlock does.
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: true });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "This device", "Only key");
	await expect(popup.getByText("Only key")).toBeVisible();
	await turnOffMasterPassword(popup);

	await popup.getByRole("button", { name: "Reset", exact: true }).click();
	await expect(popup.getByRole("heading", { name: "Your new emergency code" })).toBeVisible();
	await expect(popup.getByText(/Couldn't verify your key/i)).toHaveCount(0);
});

test("a key-only vault is asked for a master password before it can add a device", async ({
	context,
	extensionId,
}) => {
	// Pairing hands over the vault and the re-entered master password signs the new device in, so a
	// vault unlocked by keys alone must turn a password on first rather than pair unsigned.
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: true });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "This device", "Only key");
	await expect(popup.getByText("Only key")).toBeVisible();
	await turnOffMasterPassword(popup);

	await popup.getByRole("button", { name: "Sync", exact: true }).click();
	await popup.getByRole("button", { name: /^Devices/ }).click();
	await popup.getByRole("button", { name: "Add a device", exact: true }).first().click();
	await expect(popup.getByText("Adding a device needs a master password")).toBeVisible();
	await expect(popup.getByText(/bramble-pair-1\./)).toHaveCount(0);

	await popup.getByRole("button", { name: "Turn on master password" }).click();
	await expect(popup.getByText(/Off\. You unlock by tapping a key/i)).toBeVisible();
});

test("a synced vault keeps its master password until this device leaves sync", async ({
	context,
	extensionId,
}) => {
	// Pairing requires a master password, and a synced vault can pair again at any time.
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	// What an enrollment writes, without a second real device.
	const sw = await backgroundWorker(context);
	await sw.evaluate(async () => {
		const reg = (await chrome.storage.local.get("vault.registry"))["vault.registry"] as {
			vaults: { id: string }[];
		};
		await chrome.storage.local.set({
			[`sync.group:${reg.vaults[0]!.id}`]: {
				groupKey: "dGVzdC1ncm91cA==",
				roster: { devices: [], revoked: [] },
			},
		});
	});

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: true });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);
	await addTapToUnlockKey(popup, "This device", "Only key");
	await expect(popup.getByText("Only key")).toBeVisible();

	const toggle = popup.getByRole("button", { name: /Require master password to unlock/i });
	await expect(toggle).toBeDisabled();
	await expect(popup.getByText(/Pairing devices needs a master password/)).toBeVisible();

	await gotoSync(popup);
	await popup.getByRole("button", { name: "Stop syncing this device" }).click();
	await popup.getByRole("button", { name: "Stop syncing", exact: true }).click();
	// The Devices page is a step into the Sync tab; Security is a tab beside it.
	await popup.getByRole("button", { name: "Go back" }).click();
	await popup.getByRole("button", { name: "Security", exact: true }).click();
	await expect(toggle).toBeEnabled();
	await turnOffMasterPassword(popup);
});

// A new key is a new way in, so a popup left unlocked must not be enough to add a stranger's.
test("adding a key needs the master password, and a wrong one adds nothing", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: true });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "This device", "Stranger's key", `${STRONG_PW}-wrong`);
	await expect(popup.getByText("Incorrect master password")).toBeVisible();
	await expect(popup.getByRole("dialog")).toBeVisible();

	await popup.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
	await popup.getByRole("button", { name: "This device", exact: true }).click();
	await expect(popup.getByRole("dialog")).toBeHidden();
	await expect(popup.getByText("Stranger's key")).toBeVisible();
	const labels = await popup.evaluate(
		async () =>
			(await chrome.storage.local.get("pref.securityKeyLabels"))["pref.securityKeyLabels"],
	);
	expect(Object.keys(labels as object)).toHaveLength(1);
});

// Without a master password, a tap of a key the vault has stands in for it. One authenticator, so
// the tap can only go to the key that holds the credential (with a second attached, Chrome hands
// it to whichever answers first); adding it again then fails as a key the vault already has, which
// is only reached once the tap has passed.
test("a key-only vault asks for a tap of a key it has before adding one", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: true });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "This device", "Only key");
	await expect(popup.getByText("Only key")).toBeVisible();
	await turnOffMasterPassword(popup);

	await popup.evaluate(() => {
		const get = navigator.credentials.get.bind(navigator.credentials);
		(window as unknown as { taps: number }).taps = 0;
		navigator.credentials.get = (opts) => {
			(window as unknown as { taps: number }).taps++;
			return get(opts);
		};
	});
	await popup.getByRole("button", { name: "Add", exact: true }).click();
	await expect(popup.getByLabel("Master password", { exact: true })).toHaveCount(0);
	await expect(
		popup.getByText(/You'll confirm it's you with one of your keys first\./),
	).toBeVisible();
	await popup.getByRole("button", { name: "This device", exact: true }).click();

	await expect(popup.getByText("This key is already added.")).toBeVisible();
	await expect(popup.getByText(/Couldn't verify your key/)).toHaveCount(0);
	expect(await popup.evaluate(() => (window as unknown as { taps: number }).taps)).toBe(1);
});

// A password set on a key-only vault is a new way in, and every other check would then take it, so
// setting one asks for a tap of a key the vault already has.
test("a key-only vault asks for a tap of a key it has before a master password is set", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const popup = await context.newPage();
	await addVirtualAuthenticator(popup, { hasPrf: true });
	await openPopup(popup, extensionId, { detached: true });
	await expectUnlocked(popup);

	await addTapToUnlockKey(popup, "This device", "Only key");
	await expect(popup.getByText("Only key")).toBeVisible();
	const toggle = popup.getByRole("button", { name: /Require master password to unlock/i });
	await turnOffMasterPassword(popup);

	await popup.evaluate(() => {
		const get = navigator.credentials.get.bind(navigator.credentials);
		(window as unknown as { taps: number }).taps = 0;
		navigator.credentials.get = (opts) => {
			(window as unknown as { taps: number }).taps++;
			return get(opts);
		};
	});
	await toggle.click();
	await expect(
		popup.getByText(/You'll confirm it's you with one of your keys first\./),
	).toBeVisible();
	const chosen = `${STRONG_PW}-again`;
	await popup.getByLabel("New password", { exact: true }).fill(chosen);
	await popup.getByLabel("Confirm new password", { exact: true }).fill(chosen);
	await popup.getByRole("button", { name: "Set password", exact: true }).click();

	await expect(popup.getByText("Master password set.")).toBeVisible();
	await expect(popup.getByText(/Required to unlock your vault\./)).toBeVisible();
	expect(await popup.evaluate(() => (window as unknown as { taps: number }).taps)).toBe(1);
});
