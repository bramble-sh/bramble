import { Capacitor } from "@capacitor/core";
import type { HttpBodySource } from "@core/adapters/http";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// A file the user keeps (a backup, a KeePass export, the emergency code) goes out through the
// system save dialog on Android and the share sheet on iOS. What this decides, pinned without a
// device: which of the two, what it is handed, whether the file counts as saved, and that the
// copy staged for it, in a folder of its own, is deleted either way.

const h = vi.hoisted(() => ({
	calls: [] as string[],
	platform: "ios",
	shareError: null as Error | null,
	saved: true,
	saveError: null as Error | null,
	writeError: null as Error | null,
	uriError: null as Error | null,
	lastSave: null as { srcPath: string; name: string; mime: string } | null,
	/** Saves left open for the test to answer, in its own order, while `holdSaves` is on. */
	holdSaves: false,
	held: [] as { srcPath: string; answer: (saved: boolean) => void }[],
}));

vi.mock("@capacitor/filesystem", () => ({
	Directory: { Cache: "CACHE" },
	Filesystem: {
		mkdir: async ({ path }: { path: string }) => {
			h.calls.push(`mkdir:${path}`);
		},
		writeFile: async ({ path }: { path: string }) => {
			h.calls.push(`write:${path}`);
			if (h.writeError) throw h.writeError;
		},
		appendFile: async ({ path }: { path: string }) => {
			h.calls.push(`append:${path}`);
		},
		getUri: async ({ path }: { path: string }) => {
			if (h.uriError) throw h.uriError;
			return { uri: `file:///cache/${path}` };
		},
		deleteFile: async ({ path }: { path: string }) => {
			h.calls.push(`delete:${path}`);
		},
		rmdir: async ({ path }: { path: string }) => {
			h.calls.push(`rmdir:${path}`);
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
// The save dialog's plugin (FileSaverPlugin.kt), and only it, answers as the test says: what
// ./file-saver makes of those answers runs as it does on a device.
vi.mock("@capacitor/core", async (importOriginal) => {
	const core = await importOriginal<typeof import("@capacitor/core")>();
	const saver = {
		saveAs: async (o: { srcPath: string; name: string; mime: string }) => {
			h.calls.push(`save:${o.srcPath}`);
			h.lastSave = o;
			if (h.holdSaves) {
				const saved = await new Promise<boolean>((answer) => {
					h.held.push({ srcPath: o.srcPath, answer });
				});
				return { saved };
			}
			if (h.saveError) throw h.saveError;
			return { saved: h.saved };
		},
	};
	return {
		...core,
		registerPlugin: ((name: string, impl?: object) =>
			name === "FileSaver" ? saver : core.registerPlugin(name, impl)) as typeof core.registerPlugin,
	};
});
vi.mock("../auto-lock", () => ({
	armFilePickGrace: () => h.calls.push("grace"),
	keepUnlockedOnce: () => {},
	showVaultOnScreen: () => {},
}));

const { mobileShell } = await import("./shell");
const { sweepExportFolders } = await import("./export-folder");
const { startOpenedCopySweeps } = await import("./file-presenter");
const { closed } = await import("./vault-session");
const { activateLocale } = await import("@core/i18n");
// The shell asks on every export, as the bridge only says which platform it is once injected.
vi.spyOn(Capacitor, "getPlatform").mockImplementation(() => h.platform);

// As the app does before anything can be saved: what the dialog's refusals say is translated.
beforeAll(() => activateLocale("en"));

beforeEach(() => {
	h.calls = [];
	h.shareError = null;
	h.saved = true;
	h.saveError = null;
	h.writeError = null;
	h.uriError = null;
	h.lastSave = null;
	h.holdSaves = false;
	h.held = [];
});

const save = (bytes: Uint8Array | HttpBodySource) =>
	mobileShell.exportBytes?.("vault.bramble", bytes, "application/octet-stream");

/** The calls made, with each export's folder, a fresh UUID, numbered in the order it appeared. */
function calls(): string[] {
	const folders: string[] = [];
	return h.calls.map((call) =>
		call.replace(/exports\/([0-9a-f-]{36})/g, (_, id: string) => {
			if (!folders.includes(id)) folders.push(id);
			return `exports/${folders.indexOf(id) + 1}`;
		}),
	);
}

const keepassExport = () => ({
	path: "/cache/exports/kdbx-1/v.kdbx",
	size: 1,
	read: async () => new Uint8Array(1),
});

describe("the mobile shell's exports on iOS", () => {
	beforeEach(() => {
		h.platform = "ios";
	});

	it("stages the file in a folder of its own, holds off the lock, shares it, then deletes the folder", async () => {
		await expect(save(new Uint8Array([1, 2]))).resolves.toBe(true);
		expect(calls()).toEqual([
			"mkdir:exports/1",
			"write:exports/1/vault.bramble",
			"grace",
			"share:file:///cache/exports/1/vault.bramble",
			"rmdir:exports/1",
		]);
	});

	// Closing the sheet with Back rejects. Nothing was saved, so nothing may say it was.
	it("counts a dismissed share sheet as nothing saved, and still deletes the staged copy", async () => {
		h.shareError = new Error("Share canceled");
		await expect(save(new Uint8Array([1]))).resolves.toBe(false);
		expect(calls()).toContain("rmdir:exports/1");
	});

	it("passes on a real failure, and still deletes the staged copy", async () => {
		h.shareError = new Error("Error sharing item");
		await expect(save(new Uint8Array([1]))).rejects.toThrow("Error sharing item");
		expect(calls()).toContain("rmdir:exports/1");
	});

	it("shares a KeePass export from where the core wrote it, and leaves it to its owner", async () => {
		const written = keepassExport();
		await expect(save(written)).resolves.toBe(true);
		h.shareError = new Error("Share canceled");
		await expect(save(written)).resolves.toBe(false);
		expect(h.calls).toEqual([
			"grace",
			"share:file:///cache/exports/kdbx-1/v.kdbx",
			"grace",
			"share:file:///cache/exports/kdbx-1/v.kdbx",
		]);
	});
});

// Android's share sheet has no reliable "save to device" target (#217), so every export goes to
// the system save dialog instead, which copies the file from where it is on disk.
describe("the mobile shell's exports on Android", () => {
	beforeEach(() => {
		h.platform = "android";
	});

	it("stages the file in a folder of its own, holds off the lock, saves it where the user picks, then deletes the folder", async () => {
		await expect(save(new Uint8Array([1, 2]))).resolves.toBe(true);
		expect(calls()).toEqual([
			"mkdir:exports/1",
			"write:exports/1/vault.bramble",
			"grace",
			"save:/cache/exports/1/vault.bramble",
			"rmdir:exports/1",
		]);
		expect(h.lastSave).toEqual({
			srcPath: expect.stringMatching(/^\/cache\/exports\/[0-9a-f-]{36}\/vault\.bramble$/),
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
		expect(calls()).toEqual([
			"mkdir:exports/1",
			"write:exports/1/vault.bramble",
			"grace",
			"save:/cache/exports/1/vault.bramble",
			"rmdir:exports/1",
		]);
	});

	// A cancel comes back as `saved: false`, so a rejection is always a failed copy or a dialog
	// that couldn't open, whatever it says: the caller shows it rather than carry on as if
	// nothing happened.
	it("passes on a failed save, and still deletes the staged copy", async () => {
		for (const message of ["write failed: ENOSPC (No space left on device)", "Canceled"]) {
			h.calls = [];
			h.saveError = new Error(message);
			await expect(save(new Uint8Array([1]))).rejects.toThrow(message);
			expect(calls()).toContain("rmdir:exports/1");
		}
	});

	// The plugin opens one dialog at a time, and only with the app on screen. A save it turns
	// away rejects, rather than resolve as nothing saved: that would pass for the user backing
	// out, which every caller answers with silence. What it says is in the user's language, as
	// callers show it as it is.
	it("passes on a save whose dialog couldn't open as an error that says why, and still deletes the staged copy", async () => {
		const refusals = [
			[
				"SAVE_DIALOG_BUSY",
				"Another save dialog is still open.",
				"Another save dialog was already open. Try again.",
			],
			[
				"SAVE_DIALOG_NOT_SHOWN",
				"The save dialog didn't open.",
				"The save dialog didn't open. Try again.",
			],
		];
		for (const [code, native, says] of refusals) {
			h.calls = [];
			h.saveError = Object.assign(new Error(native), { code });
			await expect(save(new Uint8Array([1]))).rejects.toHaveProperty("message", says);
			expect(calls()).toContain("rmdir:exports/1");
		}
	});

	// A backup of any size: written to the cache a chunk at a time and saved from there. The
	// dialog is handed its path, so no byte of it comes back over the bridge.
	it("saves a backup streamed to the cache from there", async () => {
		const backup: HttpBodySource = { size: 3, read: async () => new Uint8Array(3) };
		await expect(save(backup)).resolves.toBe(true);
		expect(calls()).toEqual([
			"mkdir:exports/1",
			"write:exports/1/vault.bramble",
			"append:exports/1/vault.bramble",
			"grace",
			"save:/cache/exports/1/vault.bramble",
			"rmdir:exports/1",
		]);
	});

	// A staging that fails partway (a full disk, a backup that can't be read) leaves no file
	// either: there's no save for it to wait on.
	it("deletes the folder it staged in, whatever the export came to", async () => {
		const unreadable: HttpBodySource = { size: 3, read: () => Promise.reject(new Error("EIO")) };
		const cases: [string, Partial<typeof h>, Uint8Array | HttpBodySource][] = [
			["saved", {}, new Uint8Array([1])],
			["backed out of", { saved: false }, new Uint8Array([1])],
			["failed to save", { saveError: new Error("ENOSPC") }, new Uint8Array([1])],
			["failed to stage", { writeError: new Error("ENOSPC") }, new Uint8Array([1])],
			["unreadable", {}, unreadable],
			// The folder is made before its path is known.
			["lost its path", { uriError: new Error("Unable to get URI") }, new Uint8Array([1])],
		];
		for (const [outcome, arrange, bytes] of cases) {
			Object.assign(
				h,
				{ calls: [], saved: true, saveError: null, writeError: null, uriError: null },
				arrange,
			);
			await save(bytes)?.catch(() => {});
			const folders = calls().filter((call) => /^(mkdir|rmdir):/.test(call));
			expect(folders, outcome).toEqual(["mkdir:exports/1", "rmdir:exports/1"]);
		}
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
			"save:/cache/exports/kdbx-1/v.kdbx",
			"grace",
			"save:/cache/exports/kdbx-1/v.kdbx",
			"grace",
			"save:/cache/exports/kdbx-1/v.kdbx",
		]);
	});
});

// The dialog answers before the copy is done, and a large backup's copy runs on after it, while
// the app is usable again: Export can be tapped again, or the emergency code's Download twice.
// Staged at one path, the second export would cut short the file the first's copy reads, and
// the first's cleanup would delete the file the second is still writing.
describe("two exports at once", () => {
	beforeEach(() => {
		h.platform = "android";
		h.holdSaves = true;
	});

	it("stages each in a folder of its own, and neither deletes the other's file", async () => {
		const first = save(new Uint8Array([1]));
		await vi.waitFor(() => expect(h.held).toHaveLength(1));
		const second = save(new Uint8Array([2, 3]));
		await vi.waitFor(() => expect(h.held).toHaveLength(2));
		const [one, two] = h.held;
		expect(one?.srcPath).not.toBe(two?.srcPath);
		const cleanups = () => calls().filter((call) => /^(rmdir|delete):/.test(call));

		two?.answer(true);
		await expect(second).resolves.toBe(true);
		expect(cleanups()).toEqual(["rmdir:exports/2"]);
		one?.answer(true);
		await expect(first).resolves.toBe(true);
		expect(calls()).toEqual([
			"mkdir:exports/1",
			"write:exports/1/vault.bramble",
			"grace",
			"save:/cache/exports/1/vault.bramble",
			"mkdir:exports/2",
			"write:exports/2/vault.bramble",
			"grace",
			"save:/cache/exports/2/vault.bramble",
			"rmdir:exports/2",
			"rmdir:exports/1",
		]);
	});
});

// A lock can come while the save dialog is open, once the file-pick grace runs out or at an idle
// timeout. It sweeps the decrypted copies attachments are opened from, never an export's folder:
// the dialog is about to copy the file in it.
describe("a lock while the save dialog is open", () => {
	beforeEach(() => {
		h.platform = "android";
		h.holdSaves = true;
	});

	it("leaves the staged export for the dialog to copy, and the save deletes it once done", async () => {
		const stop = startOpenedCopySweeps();
		try {
			const exporting = save(new Uint8Array([1]));
			await vi.waitFor(() => expect(h.held).toHaveLength(1));
			closed({ cause: "auto" });
			await vi.waitFor(() => expect(calls().filter((c) => c === "rmdir:open")).toHaveLength(2));
			expect(calls().filter((c) => c.startsWith("rmdir:exports"))).toEqual([]);

			h.held[0]?.answer(true);
			await expect(exporting).resolves.toBe(true);
			expect(calls().filter((c) => c.startsWith("rmdir:exports"))).toEqual(["rmdir:exports/1"]);
		} finally {
			stop();
		}
	});
});

// An app killed with the save dialog open never gets to delete what it staged, and the
// emergency code is plaintext. Older builds staged it in the cache dir's root.
describe("the sweep at startup", () => {
	it("deletes every staged export, and the emergency code where older builds staged it", async () => {
		await sweepExportFolders();
		expect(h.calls).toEqual(["rmdir:exports", "delete:bramble-emergency-code.txt"]);
	});
});
