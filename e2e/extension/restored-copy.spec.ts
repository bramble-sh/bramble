import { expect, test } from "./fixtures";
import {
	backgroundWorker,
	createVault,
	lock,
	openPopup,
	seedExampleLogin,
	unlock,
} from "./helpers";

// A vault file that won't open is replaced by the copy saved before its last write, and the app
// says the last change may be missing rather than dropping it without a word.

test("a damaged vault file opens from the copy saved before, and says so", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup, "https://example.com", "First Login");
	await seedExampleLogin(popup, "https://example.org", "Second Login");
	await lock(popup);

	const sw = await backgroundWorker(context);
	await sw.evaluate(async () => {
		const all = await chrome.storage.local.get(null);
		const live = Object.keys(all).find((k) => k.startsWith("vault-blob-b64:"));
		if (!live) throw new Error("no vault file in storage");
		await chrome.storage.local.set({ [live]: btoa("not a vault") });
	});

	await unlock(popup);
	const notice = popup.getByText(
		"This vault's file was damaged, so its previous copy was opened. Your last change may be missing.",
	);
	await expect(notice).toBeVisible();
	await expect(popup.getByText("First Login")).toBeVisible();
	await expect(popup.getByText("Second Login")).toBeHidden();

	await popup.getByRole("button", { name: "Dismiss" }).click();
	await expect(notice).toBeHidden();
});
