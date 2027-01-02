import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ asks: [] as ((reply: unknown) => void)[] }));
vi.mock("./lifecycle", () => ({
	safeRequest: () => new Promise((resolve) => h.asks.push(resolve)),
}));

const settle = () => new Promise((r) => setTimeout(r, 0));
let page: typeof import("./page-settings");

beforeEach(async () => {
	h.asks = [];
	vi.resetModules();
	page = await import("./page-settings");
});

it("asks once, and hands each follower its value, early or late", async () => {
	const early = vi.fn();
	page.followPageSetting("size", early);
	page.askPageSettings();
	page.askPageSettings();
	expect(h.asks).toHaveLength(1);
	h.asks[0]?.({ ok: true, data: { size: 2 } });
	await settle();
	expect(early.mock.calls).toEqual([[2]]);
	const late = vi.fn();
	page.followPageSetting("size", late);
	expect(late.mock.calls).toEqual([[2]]);
});

it("asks again after an ask nobody answered", async () => {
	page.askPageSettings();
	h.asks[0]?.(undefined);
	await settle();
	page.askPageSettings();
	expect(h.asks).toHaveLength(2);
});

it("keeps a change pushed while the answer was on its way", async () => {
	const size = vi.fn();
	page.followPageSetting("size", size);
	page.askPageSettings();
	page.pushPageSettings({ size: 3 });
	h.asks[0]?.({ ok: true, data: { size: 2 } });
	await settle();
	expect(size.mock.calls).toEqual([[3]]);
});
