import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Page } from "@playwright/test";
import { sealPortableVaultFile } from "../../packages/core/src/export/portable-vault";
import { expect, test } from "./fixtures";
import { createVault, openPopup, openSettings, optionsUrl, STRONG_PW } from "./helpers";

// A .bramble is a file anyone can write. One that names an unlock key (the hidden entry that lets
// this device's browser unlock with Touch ID) can't plant it here, and a date no Date can hold
// doesn't stop a KeePass export.

const dir = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.resolve(dir, "../../clients/extension/public/wasm");
const FILE_PW = "Pl4nt-Br4mbl3-F1le-Qx8";
const KEEPASS_PW = "Kd8-bxE-3xp0rt-Qw7-zL2";
/** One past the largest time a Date holds. */
const BEYOND = 8.64e15 + 1;

const login = (name: string, extra: object = {}) => ({
	type: "login",
	name,
	urls: ["https://example.com"],
	username: "octocat@example.com",
	password: "hunter2-c0rrect-h0rse",
	...extra,
});

/** Sealed by the core's own portable writer, entries exactly as given. */
async function brambleFile(entries: object[]): Promise<string> {
	const wasm = await import(pathToFileURL(path.join(WASM, "vault_crypto.js")).href);
	wasm.initSync({ module: readFileSync(path.join(WASM, "vault_crypto_bg.wasm")) });
	const bytes = await sealPortableVaultFile(
		{
			sealPortableVault: async ({ entriesJson, password, magicVersion }) =>
				wasm.seal_portable_vault(entriesJson, password, magicVersion),
		},
		entries as never,
		FILE_PW,
	);
	const out = path.join(mkdtempSync(path.join(tmpdir(), "bramble-planted-")), "planted.bramble");
	writeFileSync(out, bytes);
	return out;
}

async function importBramble(page: Page, extensionId: string, file: string) {
	await page.goto(`${optionsUrl(extensionId)}?screen=import-backup`);
	const card = page
		.locator("label")
		.filter({ hasText: /Bramble/ })
		.first();
	await card.locator('input[type="file"]').setInputFiles(file);
	await page.locator('input[type="password"]').first().fill(FILE_PW);
	await page.getByRole("button", { name: /Open database/i }).click();
}

test("a .bramble can't plant an unlock key, and a date out of range still exports", async ({
	context,
	extensionId,
}) => {
	const file = await brambleFile([
		login("Kept"),
		login("Archived long ago", { archivedAt: BEYOND }),
		{
			type: "unlock-key",
			name: "example.com",
			passkey: {
				credentialId: "Y3JlZA",
				rpId: "example.com",
				userHandle: "dQ",
				userName: "planted",
				alg: -7,
				publicKeyCose: "",
				privateKey: "",
				signCount: 0,
				createdAt: BEYOND,
			},
		},
	]);
	await createVault(await context.newPage(), extensionId);
	const page = await context.newPage();
	await importBramble(page, extensionId, file);
	await expect(page.getByText(/2 items ready to import/i)).toBeVisible();
	await page.getByRole("button", { name: /Import 2 items/i }).click();
	await expect(page.getByRole("heading", { name: /Imported 2 items/i })).toBeVisible();

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await openSettings(popup);
	await popup.getByRole("button", { name: "Security", exact: true }).click();
	await expect(popup.getByText("Emergency code").first()).toBeVisible();
	// The section hides itself, heading and all, when this device holds no unlock key.
	await expect(popup.getByRole("heading", { name: "Touch ID for your browser" })).toBeHidden();
	await expect(popup.getByText("planted")).toHaveCount(0);

	await popup.getByRole("button", { name: "Backups", exact: true }).click();
	await popup.getByRole("button", { name: "Export as KeePass" }).click();
	const modal = popup.getByRole("dialog");
	await modal.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
	await modal.getByLabel("Password for the file", { exact: true }).fill(KEEPASS_PW);
	await modal.getByLabel("Confirm password", { exact: true }).fill(KEEPASS_PW);
	const download = popup.waitForEvent("download");
	await modal.getByRole("button", { name: "Export", exact: true }).click();
	expect((await download).suggestedFilename()).toMatch(/\.kdbx$/);
	// Written: it asks for the file to be deleted once done with, and closes on Done.
	await expect(modal.getByText(/^File saved\. Delete it once you're done with it/)).toBeVisible();
	await modal.getByRole("button", { name: "Done", exact: true }).click();
	await expect(modal).toBeHidden();
});
