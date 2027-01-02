import { createPrivateKey, createPublicKey } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { launchPeerBrowser, olderExtension } from "../extension/fixtures";
import { optionsUrl, popupUrl, unlock } from "../extension/helpers";
import {
	APPROVE,
	APPROVE_QUESTION,
	addLogin,
	createVault,
	enterCode,
	expect,
	expectPaired,
	gotoSync,
	invite,
	test,
	useLocalRelay,
} from "./fixtures";

// A copy of a browser profile must not hold this device's sync private keys: they are sealed under
// the vault's key (docs/sync-keys-at-rest.md). Searches every file of each profile, so a key left
// anywhere on disk counts, not just in chrome.storage.

const PKCS8_PREFIX = {
	x25519: Buffer.from("302e020100300506032b656e04220420", "hex"),
	ed25519: Buffer.from("302e020100300506032b657004220420", "hex"),
};

/** The base64 public key of a 32-byte private key of this kind. */
function publicOf(kind: keyof typeof PKCS8_PREFIX, raw: Buffer): string {
	const key = createPrivateKey({
		key: Buffer.concat([PKCS8_PREFIX[kind], raw]),
		format: "der",
		type: "pkcs8",
	});
	return createPublicKey(key)
		.export({ format: "der", type: "spki" })
		.subarray(-32)
		.toString("base64");
}

function filesUnder(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const full = path.join(dir, e.name);
		if (e.isDirectory()) return filesUnder(full);
		return e.isFile() && statSync(full).size < 200_000_000 ? [full] : [];
	});
}

/** Every base64 value of 32 bytes written anywhere in a profile. */
function thirtyTwoByteValues(dir: string): Set<string> {
	const found = new Set<string>();
	for (const file of filesUnder(dir)) {
		for (const m of readFileSync(file)
			.toString("latin1")
			.matchAll(/[A-Za-z0-9+/]{43}=/g)) {
			found.add(m[0]);
		}
	}
	return found;
}

/** Each device's Noise key and roster-signing key, from this peer's roster. */
async function rosterKeys(page: Page): Promise<string[]> {
	const all = await page.evaluate(() => chrome.storage.local.get(null));
	const group = Object.entries(all).find(([k]) => k.startsWith("sync.group:"))?.[1] as
		| { roster: { devices: { publicKey: string; sigKey?: string }[] } }
		| undefined;
	return (group?.roster.devices ?? []).flatMap((d) => [
		d.publicKey,
		...(d.sigKey ? [d.sigKey] : []),
	]);
}

/** This vault's two sync key records, as stored. */
async function storedKeys(page: Page): Promise<Record<string, Record<string, unknown>>> {
	return page.evaluate(async () => {
		const all = await chrome.storage.local.get(null);
		const find = (prefix: string) =>
			Object.entries(all).find(([k]) => k.startsWith(`${prefix}:`))?.[1] ?? {};
		return { device: find("sync.deviceKeypair"), signing: find("sync.signingKey") };
	});
}

test("a copy of either browser's profile holds no sync private key", async ({ ext, ext2 }) => {
	await createVault(ext.page);
	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	const code = await invite(ext.page);
	await ext2.page.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(ext2.page, code);
	await expect(ext.page.getByText(APPROVE_QUESTION)).toBeVisible({ timeout: 90_000 });
	await ext.page.getByRole("button", { name: APPROVE }).click();
	await expect(ext2.page.getByRole("heading", { name: "Vault unlocked" })).toBeVisible({
		timeout: 90_000,
	});
	await expectPaired(ext.page, 2);
	await expect.poll(() => rosterKeys(ext2.page)).toHaveLength(4);
	const roster = await rosterKeys(ext2.page);

	await ext.context.close();
	await ext2.context.close();
	for (const peer of [ext, ext2]) {
		const values = thirtyTwoByteValues(peer.profileDir);
		// The search does reach what is stored: the roster's public keys are there.
		expect(roster.some((k) => values.has(k))).toBe(true);
		const privateKeys = [...values].filter((v) => {
			const raw = Buffer.from(v, "base64");
			return roster.includes(publicOf("x25519", raw)) || roster.includes(publicOf("ed25519", raw));
		});
		expect(privateKeys).toEqual([]);
	}
});

// The upgrade path: a browser that paired on a build that stored the keys plain, then updated in
// place. The first unlock seals them, and it is still the same device to the group.
test("a browser that paired with plain keys seals them once it updates", async ({ ext }) => {
	const old = olderExtension({ before: "1.48.2" });
	test.skip(!old.path, old.why);
	test.setTimeout(360_000);

	const profileDir = mkdtempSync(path.join(tmpdir(), "bramble-e2e-upgrade-"));
	try {
		// --- the old build makes the vault and invites, this one joins ---
		const before = await launchPeerBrowser(profileDir, old.path ?? undefined);
		const setup = await before.context.newPage();
		await setup.goto(optionsUrl(before.extensionId));
		await setup.locator("#root").waitFor();
		await createVault(setup);
		const inviter = await before.context.newPage();
		await inviter.goto(popupUrl(before.extensionId));
		await gotoSync(inviter);
		await useLocalRelay(inviter);
		const code = await invite(inviter);
		await ext.page.getByRole("button", { name: /Join a device/i }).click();
		await enterCode(ext.page, code);
		await expect(inviter.getByText(APPROVE_QUESTION)).toBeVisible({ timeout: 90_000 });
		await inviter.getByRole("button", { name: APPROVE }).click();
		await expect(ext.page.getByRole("heading", { name: "Vault unlocked" })).toBeVisible({
			timeout: 90_000,
		});
		const plain = await storedKeys(inviter);
		expect(typeof plain.device?.privateKey).toBe("string");
		expect(typeof plain.signing?.secretKey).toBe("string");
		await before.context.close();

		// --- updated in place: the same profile on this build ---
		// A relaunch on another path keeps the stored service worker; a store update re-registers it.
		rmSync(path.join(profileDir, "Default", "Service Worker"), { recursive: true, force: true });
		const after = await launchPeerBrowser(profileDir);
		const popup = await after.context.newPage();
		await popup.goto(`${popupUrl(after.extensionId)}?detached=1`);
		// The update's install events can come before the new worker runs. Its reply means it runs,
		// with its crypto host made: it makes one before answering.
		await expect
			.poll(() =>
				popup.evaluate(() =>
					chrome.runtime.sendMessage({ type: "CRYPTO_IS_LOCKED" }).then(
						(reply) => reply?.ok === true,
						() => false,
					),
				),
			)
			.toBe(true);
		await unlock(popup);

		const sealed = await storedKeys(popup);
		for (const [kind, secret] of [
			["device", plain.device.privateKey],
			["signing", plain.signing.secretKey],
		] as const) {
			expect(sealed[kind]).toEqual({
				publicKey: plain[kind].publicKey,
				sealed: [expect.any(String)],
			});
			expect(
				JSON.stringify(await popup.evaluate(() => chrome.storage.local.get(null))),
			).not.toContain(secret);
		}

		// --- still the same device to the group: an edit from the other browser arrives ---
		const joined = await ext.context.newPage();
		await joined.goto(`${popupUrl(ext.extensionId)}?detached=1`);
		await addLogin(joined, "Added after the update");
		await expect(popup.getByText("Added after the update")).toBeVisible({ timeout: 90_000 });
		await after.context.close();
	} finally {
		rmSync(profileDir, { recursive: true, force: true });
	}
});
