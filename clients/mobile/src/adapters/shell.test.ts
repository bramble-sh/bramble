import { Capacitor } from "@capacitor/core";
import type { HttpBodySource } from "@core/adapters/http";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A file the user keeps (a backup, a KeePass export, the emergency code) goes out through the
// system save dialog on Android and the share sheet on iOS. What this decides, pinned without a
// device: which of the two, what it is handed, whether the file counts as saved, and that the
// copy staged for it is deleted either way.

const h = vi.hoisted(() => ({
	calls: [] as string[],
	platform: "ios",
	shareError: null as Error | null,
	saved: true,
	saveError: null as Error | null,
	lastSave: null as { srcPath: string; name: string; mime: string } | null,
}));

vi.mock("@capacitor/filesystem", () => ({
	Directory: { Cache: "CACHE" },
	Filesystem: {
		writeFile: async ({ path }: { path: string }) => {
			h.calls.push(`write:${path}`);
		},
		appendFile: async ({ path }: { path: string }) => {
			h.calls.push(`append:${path}`);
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
vi.mock("./file-saver", () => ({
	FileSaver: {
		saveAs: async (o: { srcPath: string; name: string; mime: string }) => {
			h.calls.push(`save:${o.srcPath}`);
			h.lastSave = o;
			if (h.saveError) throw h.saveError;
			return { saved: h.saved };
		},
	},
}));
vi.mock("../auto-lock", () => ({
	armFilePickGrace: () => h.calls.push("grace"),
	keepUnlockedOnce: () => {},
}));

const { mobileShell } = await import("./shell");
// The shell asks on every export, as the bridge only says which platform it is once injected.
vi.spyOn(Capacitor, "getPlatform").mockImplementation(() => h.platform);

beforeEach(() => {
	h.calls = [];
	h.shareError = null;
	h.saved = true;
	h.saveError = null;
	h.lastSave = null;
});

const save = (bytes: Uint8Array | HttpBodySource) =>
	mobileShell.exportBytes?.("vault.bramble", bytes, "application/octet-stream");

const keepassExport = () => ({
	path: "/cache/open/kdbx-1/v.kdbx",
	size: 1,
	read: async () => new Uint8Array(1),
});

describe("the mobile shell's exports on iOS", () => {
	beforeEach(() => {
		h.platform = "ios";
	});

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
		const written = keepassExport();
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

// Android's share sheet has no reliable "save to device" target (#217), so every export goes to
// the system save dialog instead, which copies the file from where it is on disk.
describe("the mobile shell's exports on Android", () => {
	beforeEach(() => {
		h.platform = "android";
	});

	it("stages the file, holds off the lock, saves it where the user picks, then deletes the staged copy", async () => {
		await expect(save(new Uint8Array([1, 2]))).resolves.toBe(true);
		expect(h.calls).toEqual([
			"write:vault.bramble",
			"grace",
			"save:/cache/vault.bramble",
			"delete:vault.bramble",
		]);
		expect(h.lastSave).toEqual({
			srcPath: "/cache/vault.bramble",
			name: "vault.bramble",
			mime: "application/octet-stream",
		});
	});

	// The dialog shows the type, and a provider may name the file by it.
	it("hands the dialog the file's own type", async () => {
		const code = new Uint8Array([1]);
		await mobileShell.exportBytes?.("bramble-emergency-code.txt", code, "text/plain");
		expect(h.lastSave?.mime).toBe("text/plain");
	});

	// Backing out of the dialog saves nothing, so nothing may say it was saved.
	it("counts a cancelled save as nothing saved, and still deletes the staged copy", async () => {
		h.saved = false;
		await expect(save(new Uint8Array([1]))).resolves.toBe(false);
		expect(h.calls).toEqual([
			"write:vault.bramble",
			"grace",
			"save:/cache/vault.bramble",
			"delete:vault.bramble",
		]);
	});

	// A cancel comes back as `saved: false`, so a rejection is always a failed copy, whatever it
	// says: the caller shows it rather than carry on as if nothing happened.
	it("passes on a failed save, and still deletes the staged copy", async () => {
		for (const message of ["write failed: ENOSPC (No space left on device)", "Canceled"]) {
			h.calls = [];
			h.saveError = new Error(message);
			await expect(save(new Uint8Array([1]))).rejects.toThrow(message);
			expect(h.calls).toContain("delete:vault.bramble");
		}
	});

	// A backup of any size: written to the cache a chunk at a time and saved from there. The
	// dialog is handed its path, so no byte of it comes back over the bridge.
	it("saves a backup streamed to the cache from there", async () => {
		const backup: HttpBodySource = { size: 3, read: async () => new Uint8Array(3) };
		await expect(save(backup)).resolves.toBe(true);
		expect(h.calls).toEqual([
			"write:vault.bramble",
			"append:vault.bramble",
			"grace",
			"save:/cache/vault.bramble",
			"delete:vault.bramble",
		]);
	});

	it("saves a KeePass export from where the core wrote it, and leaves it to its owner", async () => {
		const written = keepassExport();
		await expect(save(written)).resolves.toBe(true);
		expect(h.lastSave?.srcPath).toBe(written.path);
		h.saved = false;
		await expect(save(written)).resolves.toBe(false);
		h.saveError = new Error("Couldn't write to that location");
		await expect(save(written)).rejects.toThrow("Couldn't write to that location");
		expect(h.calls).toEqual([
			"grace",
			"save:/cache/open/kdbx-1/v.kdbx",
			"grace",
			"save:/cache/open/kdbx-1/v.kdbx",
			"grace",
			"save:/cache/open/kdbx-1/v.kdbx",
		]);
	});
});
