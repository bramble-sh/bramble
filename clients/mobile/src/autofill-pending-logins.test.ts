import { beforeEach, describe, expect, it, vi } from "vitest";

const { peek, remove } = vi.hoisted(() => ({
	peek: vi.fn(),
	remove: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@capacitor/core", () => ({
	registerPlugin: () => ({ peekPendingLogins: peek, removePendingLogins: remove }),
}));

const decryptWithVek = vi.fn();
const cryptoFor = vi.fn((_vaultId: string) => ({ decryptWithVek }));
vi.mock("./adapters/crypto", () => ({ cryptoFor }));

const { peekPendingLogins, removePendingLogins } = await import("./autofill-pending-logins");

let n = 0;
const enc = (payload: string) => ({ iv: `iv${++n}`, ciphertext: btoa(payload) });

beforeEach(() => {
	vi.clearAllMocks();
	n = 0;
	peek.mockResolvedValue({ pending: [] });
	decryptWithVek.mockImplementation(async (_iv: string, ct: string) => {
		const s = atob(ct);
		if (s.includes("vault A")) throw new Error("aead failure");
		return s;
	});
});

describe("peekPendingLogins", () => {
	it("resolves [] when nothing is queued", async () => {
		await expect(peekPendingLogins("v1")).resolves.toEqual([]);
		expect(cryptoFor).toHaveBeenCalledWith("v1");
		// iOS unseals what was queued while the vault was locked, with that vault's key.
		expect(peek).toHaveBeenCalledWith({ vaultId: "v1" });
		expect(remove).not.toHaveBeenCalled();
	});

	it("decrypts each login and keys it by its record, leaving it queued", async () => {
		const login = {
			name: "example.com",
			url: "https://example.com",
			username: "me",
			password: "pw",
		};
		peek.mockResolvedValue({ pending: [enc(JSON.stringify(login))] });
		await expect(peekPendingLogins("v1")).resolves.toEqual([{ key: "iv1", ...login }]);
		expect(remove).not.toHaveBeenCalled();
	});

	it("keeps an app's website, unless it isn't an https address", async () => {
		const login = (website: string) =>
			enc(JSON.stringify({ url: "androidapp://im.collie.app", website, password: "pw" }));
		peek.mockResolvedValue({ pending: [login("https://collie.im"), login("http://collie.im")] });
		const [good, bad] = await peekPendingLogins("v1");
		expect(good).toHaveProperty("website", "https://collie.im");
		expect(bad).not.toHaveProperty("website");
	});

	it("leaves another vault's logins queued for it", async () => {
		peek.mockResolvedValue({ pending: [enc("from vault A")] });
		await expect(peekPendingLogins("v1")).resolves.toEqual([]);
		expect(remove).not.toHaveBeenCalled();
	});

	it("removes records that decrypt to no usable login", async () => {
		peek.mockResolvedValue({
			pending: [enc(JSON.stringify({ username: "me" })), enc("not json")],
		});
		await expect(peekPendingLogins("v1")).resolves.toEqual([]);
		expect(remove).toHaveBeenCalledWith({ ivs: ["iv1", "iv2"] });
	});

	it("reads missing text fields as empty", async () => {
		peek.mockResolvedValue({ pending: [enc(JSON.stringify({ password: "pw" }))] });
		await expect(peekPendingLogins("v1")).resolves.toEqual([
			{ key: "iv1", name: "", url: "", username: "", password: "pw" },
		]);
	});

	it("reads which login a new password is for", async () => {
		const update = { url: "", username: "me", password: "pw", entryId: "e1" };
		const plain = { username: "me", password: "pw", entryId: "" };
		peek.mockResolvedValue({ pending: [enc(JSON.stringify(update)), enc(JSON.stringify(plain))] });
		await expect(peekPendingLogins("v1")).resolves.toEqual([
			{ key: "iv1", name: "", ...update },
			{ key: "iv2", name: "", url: "", username: "me", password: "pw" },
		]);
	});

	it("resolves [] when the bridge method is absent (old build)", async () => {
		peek.mockRejectedValue(new Error("not implemented"));
		await expect(peekPendingLogins("v1")).resolves.toEqual([]);
	});
});

describe("removePendingLogins", () => {
	it("removes by record", async () => {
		await removePendingLogins(["iv1"]);
		expect(remove).toHaveBeenCalledWith({ ivs: ["iv1"] });
	});

	it("skips the bridge for nothing", async () => {
		await removePendingLogins([]);
		expect(remove).not.toHaveBeenCalled();
	});
});
