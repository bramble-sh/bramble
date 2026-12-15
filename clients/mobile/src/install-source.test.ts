import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	target: "android" as "android" | "ios",
	get: vi.fn(async (): Promise<{ installer?: string }> => ({})),
}));

vi.mock("@capacitor/core", () => ({ registerPlugin: () => ({ get: () => h.get() }) }));
vi.mock("./adapters/target", () => ({
	get mobileTarget() {
		return h.target;
	},
}));

async function load() {
	vi.resetModules();
	return import("./install-source");
}

beforeEach(() => {
	h.target = "android";
	h.get.mockReset();
	h.get.mockResolvedValue({});
});

describe("install source", () => {
	it.each(["org.fdroid.fdroid", "org.fdroid.basic", "com.looker.droidify", "dev.imranr.obtainium"])(
		"leaves updates to %s",
		async (installer) => {
			h.get.mockResolvedValue({ installer });
			const m = await load();
			await m.resolveInstallSource();
			expect(m.installedByUpdater()).toBe(true);
		},
	);

	// A browser download goes through the system installer; adb leaves no installer at all.
	it.each(["com.google.android.packageinstaller", "com.android.packageinstaller", undefined])(
		"checks for itself after an install by %s",
		async (installer) => {
			h.get.mockResolvedValue({ installer });
			const m = await load();
			await m.resolveInstallSource();
			expect(m.installedByUpdater()).toBe(false);
		},
	);

	it("checks for itself when the plugin is missing", async () => {
		h.get.mockRejectedValue(new Error("not implemented"));
		const m = await load();
		await m.resolveInstallSource();
		expect(m.installedByUpdater()).toBe(false);
	});

	it("never asks on iOS", async () => {
		h.target = "ios";
		const m = await load();
		await m.resolveInstallSource();
		expect(h.get).not.toHaveBeenCalled();
		expect(m.installedByUpdater()).toBe(false);
	});
});
