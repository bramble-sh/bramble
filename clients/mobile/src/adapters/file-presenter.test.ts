import type { FileSealer } from "@core/index";
import { fileRecord } from "@core/test/vault-fixtures";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// What this file decides, pinned without a device: the order (decrypt, then arm the grace, then
// share), the paths Rust is given, and when decrypted copies are deleted.

const h = vi.hoisted(() => ({
	calls: [] as string[],
	rmdirs: [] as string[],
	shareError: null as Error | null,
	lockListener: null as ((locked: boolean) => void) | null,
	closeListener: null as ((vaultId: string) => void) | null,
	lastOpen: null as { srcPath: string; dstPath: string; vaultId: string } | null,
	lastShare: null as { files?: string[]; title?: string } | null,
	lastSave: null as { srcPath: string; name: string; mime: string } | null,
	saved: true,
	saveError: null as Error | null,
}));

vi.mock("@capacitor/filesystem", () => ({
	Directory: { Data: "DATA", Cache: "CACHE" },
	Filesystem: {
		// Percent-encoded, as Capacitor returns them: the reason paths are decoded for Rust.
		getUri: async ({ path, directory }: { path: string; directory: string }) => ({
			uri: `file:///${directory.toLowerCase()}/${encodeURI(path)}`,
		}),
		mkdir: async ({ path }: { path: string }) => {
			h.calls.push(`mkdir:${path.split("/")[0]}`);
		},
		rmdir: async ({ path, directory }: { path: string; directory: string }) => {
			h.rmdirs.push(`${directory}:${path}`);
		},
	},
}));
vi.mock("@capacitor/share", () => ({
	Share: {
		share: async (o: { files?: string[]; title?: string }) => {
			h.calls.push("share");
			h.lastShare = o;
			if (h.shareError) throw h.shareError;
		},
	},
}));
vi.mock("@capacitor/core", () => ({
	registerPlugin: () => ({
		saveAs: async (o: { srcPath: string; name: string; mime: string }) => {
			h.calls.push("save");
			h.lastSave = o;
			if (h.saveError) throw h.saveError;
			return { saved: h.saved };
		},
	}),
}));
vi.mock("../auto-lock", () => ({
	armFilePickGrace: () => h.calls.push("grace"),
}));
vi.mock("../native-crypto", () => ({
	nativeFileCrypto: {
		openFileToPath: async (o: { srcPath: string; dstPath: string; vaultId: string }) => {
			h.calls.push("decrypt");
			h.lastOpen = o;
			return { value: 10 };
		},
	},
}));
vi.mock("./vault-session", () => ({
	onVaultStateChange: (cb: (locked: boolean) => void) => {
		h.lockListener = cb;
		return () => {};
	},
	onVaultClosed: (cb: (vaultId: string) => void) => {
		h.closeListener = cb;
		return () => {};
	},
}));

const { createMobilePresenter, createMobileSaver, startOpenedCopySweeps } = await import(
	"./file-presenter"
);
const { activateLocale } = await import("@core/i18n");

// As the app does before anything can be saved: what the dialog's refusals say is translated.
beforeAll(() => activateLocale("en"));

const VAULT = "11111111-2222-4333-8444-555555555555";
const HASH = "a".repeat(64);
const record = fileRecord({ hash: HASH });
const sealerNamed = (name: string) =>
	({ describe: async () => ({ name, mime: "application/pdf" }) }) as unknown as FileSealer;

beforeEach(() => {
	h.calls = [];
	h.rmdirs = [];
	h.shareError = null;
	h.lastOpen = null;
	h.lastShare = null;
	h.lastSave = null;
	h.saved = true;
	h.saveError = null;
});

// #217: Android's share sheet has no reliable "save to device", so Save opens the system's own.
describe("createMobileSaver", () => {
	it("decrypts, arms the grace, saves that copy, then deletes it", async () => {
		await expect(createMobileSaver(VAULT, sealerNamed("passport.pdf"))(record)).resolves.toBe(true);
		expect(h.calls).toEqual(["mkdir:open", "decrypt", "grace", "save"]);
		expect(h.lastSave).toEqual({
			srcPath: h.lastOpen?.dstPath,
			name: "passport.pdf",
			mime: "application/pdf",
		});
		// Unlike Open, nothing reads the copy once the save resolves.
		const folder = h.lastOpen?.dstPath.match(/open\/[0-9a-f-]{36}\/[0-9a-f-]{36}/)?.[0];
		expect(h.rmdirs).toEqual([`CACHE:${folder}`]);
	});

	it("reports a cancelled save, and still deletes the copy", async () => {
		h.saved = false;
		await expect(createMobileSaver(VAULT, sealerNamed("a.pdf"))(record)).resolves.toBe(false);
		expect(h.rmdirs).toHaveLength(1);
	});

	// The row under the attachment shows what a failed Save says, as it is. A dialog that couldn't
	// open, because another save's was or the app was in the background, says so in the user's
	// language. Anything else is a failed copy, passed on as the plugin put it.
	it("passes on a save whose dialog couldn't open as an error that says why, and still deletes the copy", async () => {
		const save = createMobileSaver(VAULT, sealerNamed("a.pdf"));
		h.saveError = Object.assign(new Error("Another save dialog is still open."), {
			code: "SAVE_DIALOG_BUSY",
		});
		await expect(save(record)).rejects.toHaveProperty(
			"message",
			"Another save dialog was already open. Try again.",
		);
		h.saveError = new Error("Couldn't write to that location");
		await expect(save(record)).rejects.toHaveProperty("message", "Couldn't write to that location");
		expect(h.rmdirs).toHaveLength(2);
	});
});

describe("createMobilePresenter", () => {
	// Grace before share, never after: the share sheet backgrounds the app, and an "Immediately"
	// auto-lock would otherwise sweep the copy before the chosen app has read it.
	it("decrypts, arms the auto-lock grace, then shares the copy", async () => {
		await createMobilePresenter(VAULT, sealerNamed("passport.pdf"))(record);
		expect(h.calls).toEqual(["mkdir:open", "decrypt", "grace", "share"]);
		expect(h.lastOpen?.srcPath).toBe(`/data/blobs/${VAULT}/${HASH}`);
		expect(h.lastOpen?.vaultId).toBe(VAULT);
		expect(h.lastOpen?.dstPath).toMatch(
			new RegExp(`^/cache/open/${VAULT}/[0-9a-f-]{36}/passport\\.pdf$`),
		);
		expect(h.lastShare?.title).toBe("passport.pdf");
		expect(h.lastShare?.files?.[0]).toMatch(/^file:\/\/\/cache\/open\/.+\/passport\.pdf$/);
	});

	// Rust opens paths with std::fs. Handed the raw URI, it would write a file literally named
	// with %20 in it, and the share would then point at a file that does not exist.
	it("gives Rust a decoded path for a name with spaces", async () => {
		await createMobilePresenter(VAULT, sealerNamed("my scan 2.pdf"))(record);
		expect(h.lastOpen?.dstPath).toMatch(/\/my scan 2\.pdf$/);
	});

	it("keeps a slash in the name from becoming a folder", async () => {
		await createMobilePresenter(VAULT, sealerNamed("tax/2026.pdf"))(record);
		expect(h.lastOpen?.dstPath).toMatch(/\/[0-9a-f-]{36}\/tax_2026\.pdf$/);
	});

	it("treats dismissing the share sheet as a choice, and anything else as an error", async () => {
		const present = createMobilePresenter(VAULT, sealerNamed("a.pdf"));
		h.shareError = new Error("Share canceled");
		await expect(present(record)).resolves.toBeUndefined();
		h.shareError = new Error("No Activity found to handle Intent");
		await expect(present(record)).rejects.toThrow(/No Activity/);
	});
});

describe("startOpenedCopySweeps", () => {
	// A decrypted copy must not outlive the session it was opened in.
	it("sweeps at start and on every lock, and not on unlock", async () => {
		startOpenedCopySweeps();
		await Promise.resolve();
		expect(h.rmdirs).toEqual(["CACHE:open"]);

		h.lockListener?.(false);
		await Promise.resolve();
		expect(h.rmdirs).toHaveLength(1);

		h.lockListener?.(true);
		await Promise.resolve();
		expect(h.rmdirs).toEqual(["CACHE:open", "CACHE:open"]);
	});

	it("deletes only the copies of a vault that closed while others stay open", async () => {
		startOpenedCopySweeps();
		await Promise.resolve();
		h.closeListener?.(VAULT);
		await Promise.resolve();
		expect(h.rmdirs).toEqual(["CACHE:open", `CACHE:open/${VAULT}`]);
	});
});
