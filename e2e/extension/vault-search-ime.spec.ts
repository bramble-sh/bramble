import { expect, test } from "./fixtures";
import { addLogin, createVault, entryRow, openPopup, seedExampleLogin } from "./helpers";

// #369: a Korean IME built 네이버 in the vault search box as ㄴㅔㅇㅣㅂㅓ. The keys below are the ones
// Windows' Korean IME sends for `spdlqj`: each syllable is composed, then committed as the next
// key starts a new one.
test("composes Korean in the vault search box", async ({ context, extensionId }) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await addLogin(popup, "네이버");

	const search = popup.getByLabel("Search vault");
	await search.focus();
	const cdp = await context.newCDPSession(popup);
	const compose = (text: string) =>
		cdp.send("Input.imeSetComposition", {
			text,
			selectionStart: text.length,
			selectionEnd: text.length,
		});
	const commit = (text: string) => cdp.send("Input.insertText", { text });

	await compose("ㄴ");
	await compose("네");
	await compose("넹");
	await commit("네");
	await compose("이");
	await compose("입");
	await commit("이");
	await compose("버");
	await commit("버");

	await expect(search).toHaveValue("네이버");
	await expect(entryRow(popup, "네이버")).toBeVisible();
	await expect(entryRow(popup, "Example Login")).toHaveCount(0);
});

// #422: macOS Pinyin left the letters it was composing in front of what it committed (nihao你好),
// and a lone letter committed with Enter came out twice (aa). The composition grows key by key,
// then the chosen characters replace it.
test("composes Pinyin in the vault search box", async ({ context, extensionId }) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await addLogin(popup, "你好");

	const search = popup.getByLabel("Search vault");
	await search.focus();
	const cdp = await context.newCDPSession(popup);
	const compose = (text: string) =>
		cdp.send("Input.imeSetComposition", {
			text,
			selectionStart: text.length,
			selectionEnd: text.length,
		});
	const commit = (text: string) => cdp.send("Input.insertText", { text });

	await compose("a");
	await commit("a");
	await expect(search).toHaveValue("a");

	await search.clear();
	for (const typed of ["n", "ni", "nih", "niha", "nihao"]) await compose(typed);
	await commit("你好");

	await expect(search).toHaveValue("你好");
	await expect(entryRow(popup, "你好")).toBeVisible();
	await expect(entryRow(popup, "Example Login")).toHaveCount(0);
});
