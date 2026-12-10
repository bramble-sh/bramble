import { expect, test } from "./fixtures";
import { createVault, openPopup, optionsUrl } from "./helpers";

// Every page of the add-on shares one thread, so a file parsed on the import page would freeze
// the popup with it. The parse runs in a worker of its own; this times the popup meanwhile.
test("the popup stays live while a large file is read", async ({ context, extensionId }) => {
	// 64 Enpass items under a 300,000-folder chain: seconds of parsing, a small preview.
	const depth = 300_000;
	const folders = Array.from({ length: depth }, (_, i) => ({
		uuid: `f${i}`,
		parent_uuid: i === 0 ? "" : `f${i - 1}`,
		title: `L${i}`,
	}));
	const items = Array.from({ length: 64 }, (_, i) => ({
		uuid: `u${i}`,
		title: `Deep ${i}`,
		category: "login",
		template_type: "login.default",
		trashed: 0,
		archived: 0,
		folders: [`f${depth - 1}`],
		fields: [
			{ type: "password", label: "Password", value: "pw", sensitive: 1, deleted: 0, uid: 1 },
		],
	}));

	const page = await context.newPage();
	await createVault(page, extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);

	await page.goto(`${optionsUrl(extensionId)}?screen=import`);
	const card = page
		.locator("label")
		.filter({ hasText: /Enpass/ })
		.first();
	await card.locator('input[type="file"]').setInputFiles({
		name: "deep.json",
		mimeType: "application/json",
		buffer: Buffer.from(JSON.stringify({ folders, items })),
	});

	const preview = page.getByRole("button", { name: /Import 64 items/i });
	const started = Date.now();
	let slowest = 0;
	for (;;) {
		const t = Date.now();
		const shown = await preview.isVisible();
		await popup.evaluate(() => document.title);
		slowest = Math.max(slowest, Date.now() - t);
		if (shown) break;
		expect(Date.now() - started).toBeLessThan(60_000);
	}
	test.info().annotations.push({
		type: "timing",
		description: `${Date.now() - started} ms, slowest ${slowest} ms`,
	});
	expect(Date.now() - started).toBeGreaterThan(1_000);
	expect(slowest).toBeLessThan(1_000);
});
