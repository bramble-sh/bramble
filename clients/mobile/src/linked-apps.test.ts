import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	get: vi.fn(async (_: { package: string }): Promise<{ name?: string; icon?: string }> => ({})),
	open: vi.fn(async (_: { package: string }) => {}),
}));

vi.mock("@capacitor/core", () => ({ registerPlugin: () => h }));

const { installedApp, openApp } = await import("./linked-apps");

beforeEach(() => {
	h.get.mockReset();
	h.open.mockReset();
});

describe("linked apps", () => {
	it("gives an installed app's name, and its icon as an image", async () => {
		h.get.mockResolvedValue({ name: "Bluesky", icon: "AAAA" });
		await expect(installedApp("xyz.blueskyweb.app")).resolves.toEqual({
			name: "Bluesky",
			icon: "data:image/png;base64,AAAA",
		});
		expect(h.get).toHaveBeenCalledWith({ package: "xyz.blueskyweb.app" });
	});

	it("gives nothing for an app that isn't installed", async () => {
		h.get.mockResolvedValue({});
		await expect(installedApp("com.gone")).resolves.toBeNull();
	});

	it("gives nothing when the plugin is missing", async () => {
		h.get.mockRejectedValue(new Error("not implemented"));
		await expect(installedApp("com.gone")).resolves.toBeNull();
	});

	it("opens an app, and passes on a failure", async () => {
		h.open.mockResolvedValue(undefined);
		await openApp("xyz.blueskyweb.app");
		expect(h.open).toHaveBeenCalledWith({ package: "xyz.blueskyweb.app" });
		h.open.mockRejectedValue(new Error("not installed"));
		await expect(openApp("com.gone")).rejects.toThrow("not installed");
	});
});
