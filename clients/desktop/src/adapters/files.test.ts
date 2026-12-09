import { fileRecord } from "@core/test/vault-fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The webview half of desktop attachments. What is pinned is the marshalling, since that is
// what decides whether a file's bytes stay out of this webview: a pick is a grant, a seal takes
// it, and the only bytes that cross do so raw rather than as JSON number arrays.

const h = vi.hoisted(() => ({
	calls: [] as { cmd: string; args: unknown; options?: { headers?: Record<string, string> } }[],
	replies: {} as Record<string, unknown>,
	lockListener: null as ((locked: boolean) => void) | null,
}));

vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string, args: unknown, options?: { headers?: Record<string, string> }) => {
		h.calls.push({ cmd, args, options });
		return h.replies[cmd];
	},
}));
vi.mock("./vault-session", () => ({
	onVaultStateChange: (cb: (locked: boolean) => void) => {
		h.lockListener = cb;
		return () => {};
	},
}));

const { desktopFiles, startOpenedCopySweeps } = await import("./files");

const VAULT = "11111111-2222-4333-8444-555555555555";
const HASH = "a".repeat(64);
const record = fileRecord({ hash: HASH });

beforeEach(() => {
	h.calls = [];
	h.replies = {};
});

const call = (cmd: string) => {
	const found = h.calls.find((c) => c.cmd === cmd);
	if (!found) throw new Error(`no ${cmd} call; saw ${h.calls.map((c) => c.cmd).join(", ")}`);
	return found;
};

describe("desktop pick and seal", () => {
	// A grant, never a Blob or a path: the shell keeps the path and seals the file from disk.
	it("picks a grant, with its size so the core can refuse an oversized file", async () => {
		h.replies.files_pick = { token: "g1", name: "tax 2026.pdf", size: 1234 };
		const picked = await desktopFiles.forVault(VAULT).pick?.();
		expect(picked).toEqual({
			source: { kind: "granted", token: "g1", size: 1234 },
			name: "tax 2026.pdf",
			mime: "application/pdf",
		});
	});

	it("returns null when the dialog is cancelled", async () => {
		h.replies.files_pick = null;
		expect(await desktopFiles.forVault(VAULT).pick?.()).toBeNull();
	});

	it("seals by grant, and refuses a path or a staged source", async () => {
		h.replies.files_seal = { file: { hash: HASH }, scrub: null };
		const { sealer } = desktopFiles.forVault(VAULT);
		await sealer.seal({ kind: "granted", token: "g1" }, { name: "a.pdf", mime: "application/pdf" });
		const args = call("files_seal").args as Record<string, unknown>;
		expect(args.vaultId).toBe(VAULT);
		expect(args.source).toBe("g1");
		expect(args).not.toHaveProperty("srcPath");
		expect(JSON.parse(args.metaJson as string)).toEqual({ name: "a.pdf", mime: "application/pdf" });

		for (const source of [
			{ kind: "path" as const, path: "/tmp/a.pdf" },
			{ kind: "staged" as const, key: "k" },
		]) {
			await expect(sealer.seal(source, { name: "a", mime: "b" })).rejects.toThrow(
				/seals a file its shell granted/,
			);
		}
	});

	it("passes scrub to files_seal and returns its outcome", async () => {
		h.replies.files_seal = { file: { hash: HASH }, scrub: "scrubbed" };
		const { sealer } = desktopFiles.forVault(VAULT);
		const out = await sealer.seal(
			{ kind: "granted", token: "g2" },
			{ name: "photo.jpg", mime: "image/jpeg" },
			{ scrub: true },
		);
		expect((call("files_seal").args as Record<string, unknown>).scrub).toBe(true);
		expect(out).toEqual({ file: { hash: HASH }, scrub: "scrubbed" });
	});

	it("never asks to scrub unless told, and bytes from an import are never scrubbed", async () => {
		h.replies.files_seal = { file: { hash: HASH }, scrub: null };
		h.replies.files_seal_bytes = { hash: HASH };
		const { sealer } = desktopFiles.forVault(VAULT);
		await sealer.seal({ kind: "granted", token: "g3" }, { name: "a.pdf", mime: "application/pdf" });
		expect((call("files_seal").args as Record<string, unknown>).scrub).toBe(false);
		const out = await sealer.seal(
			{ kind: "bytes", bytes: new Uint8Array([1]) },
			{ name: "b", mime: "c" },
			{ scrub: true },
		);
		expect(out).toEqual({ file: { hash: HASH }, scrub: null });
	});

	// An import's files were read from the export in this webview, so their bytes are here
	// already. They cross once, raw, with the rest in one base64 header (the name may not be ASCII).
	it("seals bytes the webview holds raw, with the rest in one header", async () => {
		h.replies.files_seal_bytes = { hash: HASH };
		const { sealer } = desktopFiles.forVault(VAULT);
		await sealer.seal(
			{ kind: "blob", blob: new Blob(["scan"]) },
			{ name: "Führerschein.png", mime: "image/png" },
		);
		const sent = call("files_seal_bytes");
		expect(sent.args).toEqual(new TextEncoder().encode("scan"));
		const header = sent.options?.headers?.["x-bramble-request"] ?? "";
		const params = JSON.parse(
			new TextDecoder().decode(Uint8Array.from(atob(header), (c) => c.charCodeAt(0))),
		);
		expect(params).toMatchObject({ vaultId: VAULT });
		expect(params.token).toMatch(/^[0-9a-f-]{36}$/);
		expect(JSON.parse(params.metaJson)).toEqual({ name: "Führerschein.png", mime: "image/png" });

		await sealer.seal({ kind: "bytes", bytes: new Uint8Array([1, 2]) }, { name: "b", mime: "c" });
		expect(h.calls.filter((c) => c.cmd === "files_seal_bytes")[1]?.args).toEqual(
			new Uint8Array([1, 2]),
		);
	});
});

describe("desktop blob store marshalling", () => {
	// Raw both ways. As number arrays, restoring or backing up a 90 MB attachment would be several
	// hundred megabytes of JSON.
	it("appends raw bytes, with the vault and key in headers", async () => {
		const { blobs } = desktopFiles.forVault(VAULT);
		h.replies.files_has = false;
		h.replies.files_staged_size = 0;
		const receipt = await blobs.receive(HASH);
		await receipt.append(new Uint8Array([1, 2, 3]));
		const appends = h.calls.filter((c) => c.cmd === "files_append_staged");
		const last = appends[appends.length - 1];
		expect(last?.args).toEqual(new Uint8Array([1, 2, 3]));
		expect(last?.options?.headers).toEqual({ "x-vault-id": VAULT, "x-key": HASH });
	});

	it("reads blob bytes back from a raw response", async () => {
		const { blobs } = desktopFiles.forVault(VAULT);
		h.replies.files_size = 3;
		h.replies.files_read = new Uint8Array([7, 8, 9]).buffer;
		expect(await blobs.read(HASH)).toEqual(new Uint8Array([7, 8, 9]));
	});
});

describe("desktop open", () => {
	it("opens with the sealed name, decrypted and opened in the shell", async () => {
		h.replies.files_open_meta = JSON.stringify({ name: "passport.pdf", mime: "application/pdf" });
		await desktopFiles.forVault(VAULT).present?.(record);
		const args = call("files_open").args as Record<string, unknown>;
		expect(args).toMatchObject({
			vaultId: VAULT,
			hash: HASH,
			name: "passport.pdf",
			noncePrefix: "np",
		});
		expect(args.token).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("says when the shell showed the file in its folder instead", async () => {
		h.replies.files_open_meta = JSON.stringify({ name: "setup.exe", mime: "" });
		h.replies.files_open = "shown";
		expect(await desktopFiles.forVault(VAULT).present?.(record)).toBe("shown");
		h.replies.files_open = "opened";
		expect(await desktopFiles.forVault(VAULT).present?.(record)).toBeUndefined();
	});

	it("sweeps decrypted copies at start and on every lock, not on unlock", () => {
		startOpenedCopySweeps();
		const sweeps = () => h.calls.filter((c) => c.cmd === "files_sweep_opened").length;
		expect(sweeps()).toBe(1);
		h.lockListener?.(false);
		expect(sweeps()).toBe(1);
		h.lockListener?.(true);
		expect(sweeps()).toBe(2);
	});

	it("deletes a vault's attachments by its id", async () => {
		await desktopFiles.deleteVault(VAULT);
		expect(call("files_delete_vault").args).toEqual({ vaultId: VAULT });
	});
});
