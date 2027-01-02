import { expect, it, vi } from "vitest";
import { IDENTITIES_SEEN_KEY } from "../content/identities-seen";
import { TEXT_SIZE_KEY } from "../content/text-scale";
import { COLORS_KEY } from "../content/theme-colors";
import { loadBackground, pageSender } from "../test/test-harness";

const page = pageSender("example.com", 3);
const local = {
	[IDENTITIES_SEEN_KEY]: true,
	[TEXT_SIZE_KEY]: 1.25,
	[COLORS_KEY]: { mode: "dark" },
	"vault-blob-b64:v1": "AA==",
};
const theThree = {
	[IDENTITIES_SEEN_KEY]: true,
	[TEXT_SIZE_KEY]: 1.25,
	[COLORS_KEY]: { mode: "dark" },
};

it("keeps extension storage to the extension's own pages, where the browser can", async () => {
	const setAccessLevel = vi.fn(async () => {});
	await loadBackground({
		beforeStart: (chrome) => Object.assign(chrome.storage.local, { setAccessLevel }),
	});
	expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
});

it("hands a page's content script the three values it draws by, and no others", async () => {
	const bg = await loadBackground({ localSeed: local });
	const { resp } = await bg.send({ type: "PAGE_SETTINGS" }, page);
	expect(resp).toEqual({ ok: true, data: theThree });
});

it("pushes a change to every tab, and nothing when another setting moves", async () => {
	const bg = await loadBackground({ localSeed: local, openTabs: [{ id: 3 }, { id: 4 }] });
	const pushes = () => bg.state.tabMessages.filter((m) => m.message.type === "PAGE_SETTINGS");
	await bg.chrome.storage.local.set({ "pref.other": 1 });
	await bg.flush();
	expect(pushes()).toEqual([]);

	await bg.chrome.storage.local.set({ [TEXT_SIZE_KEY]: 1.5 });
	await bg.flush();
	expect(pushes().map((m) => [m.tabId, m.message.payload])).toEqual([
		[3, { ...theThree, [TEXT_SIZE_KEY]: 1.5 }],
		[4, { ...theThree, [TEXT_SIZE_KEY]: 1.5 }],
	]);
});
