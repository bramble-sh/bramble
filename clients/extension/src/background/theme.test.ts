import { afterEach, describe, expect, it, vi } from "vitest";

const setIcon = vi.fn(async () => {});
const handlers: Record<string, (message: unknown) => Promise<unknown>> = {};
vi.mock("../platform-api", () => ({ api: { action: { setIcon } } }));
vi.mock("./router", () => ({
	on: (type: string, handler: (message: unknown) => Promise<unknown>) => {
		handlers[type] = handler;
	},
}));

async function report(dark: boolean) {
	vi.resetModules();
	await import("./theme");
	await handlers.THEME_ICON_SET?.({ payload: { dark } });
	return (setIcon.mock.calls.at(-1) as unknown as [{ path: Record<number, string> }])[0].path;
}

afterEach(() => vi.unstubAllGlobals());

describe("the toolbar icon", () => {
	it("follows the scheme with the plain marks", async () => {
		vi.stubGlobal("location", { protocol: "chrome-extension:" });
		expect((await report(false))[32]).toBe("icons/icon-32.png");
		expect((await report(true))[32]).toBe("icons/icon-32-dark.png");
	});

	it("takes the tinted marks on Safari, which paints greyscale ones in the accent colour", async () => {
		vi.stubGlobal("location", { protocol: "safari-web-extension:" });
		expect((await report(false))[32]).toBe("icons/safari-light-32.png");
		expect((await report(true))[32]).toBe("icons/safari-dark-32.png");
	});
});
