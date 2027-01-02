import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DESKTOP_ENTRY, DESKTOP_PW, desk, expect, test } from "./fixtures";

// The desktop keeps a mark of the vault's unlock methods outside its file (docs/vault-format.md,
// "Older files"). Put the file from before a password change back, and the app refuses it until
// the user chooses to open it anyway.
test.use({ ownApp: "older-file" });

const NEW_PW = "Desk-new-4Tq8-Hn2w-Zc6r";

test("a vault file from before a password change is refused until the user opens it anyway", async ({
	desktop,
}) => {
	const [id] = await desk<string[]>(`
		const { desktopStorage } = await import("/src/adapters/storage.ts");
		const reg = await desktopStorage.getMeta("vault.registry");
		return (reg?.vaults ?? []).map((v) => v.id);
	`);
	const file = path.join(
		desktop.home,
		`Library/Application Support/app.bramble.desktop/vaults/${id}.vlt`,
	);
	const before = readFileSync(file);

	await desk(`
		await front();
		await click(/^Settings$/);
		await click(/^Security$/);
		await click(/^Change$/);
		await fillLabel(/^Current password$/, ${JSON.stringify(DESKTOP_PW)});
		await fillLabel(/^New password$/, ${JSON.stringify(NEW_PW)});
		await fillLabel(/^Confirm new password$/, ${JSON.stringify(NEW_PW)});
		await click(/^Update password$/);
		await waitFor(() => /Master password updated/.test(text()), 25000);
		await click(/^Go to vault$/);
		await click(/^Lock (vault|all vaults)$/);
		await waitFor(() => find(/^Unlock Vault$/));
	`);
	expect(readFileSync(file).equals(before)).toBe(false);

	writeFileSync(file, before);
	const refused = await desk<string>(`
		await fillPasswords(${JSON.stringify(DESKTOP_PW)});
		await click(/^Unlock Vault$/);
		await waitFor(() => /older than expected/.test(text()), 15000);
		return text();
	`);
	expect(refused).toContain("This vault's file is older than expected");
	expect(refused).not.toContain("Unlock Vault");
	expect(readFileSync(file).equals(before)).toBe(true);

	const offered = await desk<string>(`
		await click(/^Open it anyway$/);
		await waitFor(() => find(/^Unlock Vault$/));
		return text();
	`);
	expect(offered).not.toContain("older than expected");
	expect(offered).not.toContain("Couldn't open this vault");

	const opened = await desk<string>(`
		await fillPasswords(${JSON.stringify(DESKTOP_PW)});
		await click(/^Unlock Vault$/);
		await waitFor(() => find(/^Add New$/), 15000);
		return text();
	`);
	expect(opened).toContain(DESKTOP_ENTRY);
});
