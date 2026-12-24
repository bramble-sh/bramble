import type { HttpBodySource } from "@core/adapters/http";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A file the user keeps (a backup, a KeePass export, the emergency code) goes out through the
// share sheet. What this decides, pinned without a device: whether the file counts as saved, and
// that the copy staged for the sheet is deleted either way.

const h = vi.hoisted(() => ({
	calls: [] as string[],
	shareError: null as Error | null,
}));

vi.mock("@capacitor/filesystem", () => ({
	Directory: { Cache: "CACHE" },
	Filesystem: {
		writeFile: async ({ path }: { path: string }) => {
			h.calls.push(`write:${path}`);
		},
		getUri: async ({ path }: { path: string }) => ({ uri: `file:///cache/${path}` }),
		deleteFile: async ({ path }: { path: string }) => {
			h.calls.push(`delete:${path}`);
		},
	},
}));
vi.mock("@capacitor/share", () => ({
	Share: {
		share: async (o: { files?: string[] }) => {
			h.calls.push(`share:${o.files?.join()}`);
			if (h.shareError) throw h.shareError;
			return { activityType: "" };
		},
	},
}));
vi.mock("../auto-lock", () => ({
	armFilePickGrace: () => h.calls.push("grace"),
	keepUnlockedOnce: () => {},
}));

const { mobileShell } = await import("./shell");

beforeEach(() => {
	h.calls = [];
	h.shareError = null;
});

describe("the mobile shell's exports", () => {
	const save = (bytes: Uint8Array | HttpBodySource) =>
		mobileShell.exportBytes?.("vault.bramble", bytes, "application/octet-stream");

	it("stages the file, holds off the lock, shares it, then deletes the staged copy", async () => {
		await expect(save(new Uint8Array([1, 2]))).resolves.toBe(true);
		expect(h.calls).toEqual([
			"write:vault.bramble",
			"grace",
			"share:file:///cache/vault.bramble",
			"delete:vault.bramble",
		]);
	});

	// Closing the sheet with Back rejects. Nothing was saved, so nothing may say it was.
	it("counts a dismissed share sheet as nothing saved, and still deletes the staged copy", async () => {
		h.shareError = new Error("Share canceled");
		await expect(save(new Uint8Array([1]))).resolves.toBe(false);
		expect(h.calls).toContain("delete:vault.bramble");
	});

	it("passes on a real failure, and still deletes the staged copy", async () => {
		h.shareError = new Error("Error sharing item");
		await expect(save(new Uint8Array([1]))).rejects.toThrow("Error sharing item");
		expect(h.calls).toContain("delete:vault.bramble");
	});

	it("shares a KeePass export from where the core wrote it, and leaves it to its owner", async () => {
		const written = {
			path: "/cache/open/kdbx-1/v.kdbx",
			size: 1,
			read: async () => new Uint8Array(1),
		};
		await expect(save(written)).resolves.toBe(true);
		h.shareError = new Error("Share canceled");
		await expect(save(written)).resolves.toBe(false);
		expect(h.calls).toEqual([
			"grace",
			"share:file:///cache/open/kdbx-1/v.kdbx",
			"grace",
			"share:file:///cache/open/kdbx-1/v.kdbx",
		]);
	});
});
