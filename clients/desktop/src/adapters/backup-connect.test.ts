import type { BackupTargetConfig } from "@core/backup/config";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	calls: [] as { cmd: string; args: unknown }[],
	signedIn: { id: "s1", account: "alice@example.com", held: true } as {
		id: string;
		account: string;
		held: boolean;
		refreshToken?: string;
	},
	/** Each backup_oauth_connect waits for this, so a test can finish them out of order. */
	connecting: [] as (() => void)[],
	hold: false,
	meta: new Map<string, unknown>(),
	/** The key each vault has now. */
	key: "k1",
}));

vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string, args: unknown) => {
		h.calls.push({ cmd, args });
		if (cmd === "backup_oauth_connect") {
			const signedIn = h.signedIn;
			if (h.hold) await new Promise<void>((done) => h.connecting.push(done));
			return signedIn;
		}
		if (cmd === "backup_oauth_approve" || cmd === "backup_oauth_drop") return null;
		throw new Error(`unexpected ${cmd}`);
	},
}));
vi.mock("./storage", () => ({
	desktopStorage: {
		getMeta: async (k: string) => h.meta.get(k),
		setMeta: async (k: string, v: unknown) => void h.meta.set(k, v),
	},
}));
vi.mock("./crypto", () => ({
	cryptoFor: (vaultId: string) => ({
		encryptWithVek: async (plaintext: string) => ({
			iv: "IV",
			ciphertext: `sealed for ${vaultId}:${plaintext}`,
		}),
		decryptWithVek: async () => {
			if (h.key !== "k1") throw new Error("aes decrypt: aead::Error");
			return "";
		},
		isLocked: async () => false,
	}),
}));

const { connectBackupOAuth, pendingBackupSignIn, settleBackupSignIn } = await import(
	"./backup-connect"
);
const KEY = "backup.targets:v1";
const targets = () => (h.meta.get(KEY) ?? []) as BackupTargetConfig[];
const cmds = () => h.calls.map((c) => c.cmd);
/** The id of the sign-in the panel would show for `vaultId`. */
const shown = async (vaultId = "v1") => (await pendingBackupSignIn(vaultId))?.id ?? "";

beforeEach(async () => {
	await settleBackupSignIn(await shown(), false, "v1");
	h.calls = [];
	h.signedIn = { id: "s1", account: "alice@example.com", held: true };
	h.meta = new Map();
	h.connecting = [];
	h.hold = false;
	h.key = "k1";
});

describe("connectBackupOAuth (desktop)", () => {
	it("keeps nothing until the account it names is approved", async () => {
		await connectBackupOAuth("gdrive", { vaultId: "v1" });
		expect(h.calls[0]).toEqual({
			cmd: "backup_oauth_connect",
			args: { vaultId: "v1", provider: "gdrive" },
		});
		expect(targets()).toEqual([]);
		expect(await pendingBackupSignIn("v1")).toEqual({
			id: "s1",
			provider: "gdrive",
			account: "alice@example.com",
			targetId: undefined,
		});
		expect(await pendingBackupSignIn("v2")).toBeNull();

		await settleBackupSignIn("s1", true, "v1");
		const [t] = targets();
		expect(t).toMatchObject({
			providerId: "gdrive",
			provider: "gdrive",
			creds: { wrap: "os" },
			account: "alice@example.com",
		});
		expect(h.calls[1]).toEqual({
			cmd: "backup_oauth_approve",
			args: { vaultId: "v1", signIn: "s1", targetId: t!.id },
		});
		expect(await pendingBackupSignIn("v1")).toBeNull();
	});

	it("drops a sign-in turned down, keeping nothing", async () => {
		await connectBackupOAuth("gdrive", { vaultId: "v1" });
		await settleBackupSignIn("s1", false, "v1");
		expect(targets()).toEqual([]);
		expect(h.calls[1]).toEqual({ cmd: "backup_oauth_drop", args: { signIn: "s1" } });
		expect(await pendingBackupSignIn("v1")).toBeNull();
	});

	it("can't be approved for another vault", async () => {
		await connectBackupOAuth("gdrive", { vaultId: "v1" });
		await expect(settleBackupSignIn("s1", true, "v2")).rejects.toThrow(/gone/);
		expect(h.meta.size).toBe(0);
		expect(cmds()).toEqual(["backup_oauth_connect"]);
		expect(await pendingBackupSignIn("v1")).not.toBeNull();
	});

	it("with no keychain, keeps the refresh token sealed under the vault key", async () => {
		h.signedIn = { id: "s2", account: "bob@example.com", held: false, refreshToken: "RT" };
		await connectBackupOAuth("dropbox", { vaultId: "v1" });
		expect(targets()).toEqual([]);
		await settleBackupSignIn("s2", true, "v1");
		// With the provider it is for, so it can't be handed to another one.
		expect(targets()[0]!.creds).toEqual({
			iv: "IV",
			ciphertext:
				'sealed for v1:{"provider":"dropbox","origin":null,"secrets":{"refreshToken":"RT"}}',
		});
		expect(targets()[0]!.account).toBe("bob@example.com");
		expect(cmds()).toEqual(["backup_oauth_connect"]);
	});

	it("with no keychain, asks to connect again when the vault's key changed before the approval", async () => {
		h.signedIn = { id: "s2", account: "bob@example.com", held: false, refreshToken: "RT" };
		await connectBackupOAuth("dropbox", { vaultId: "v1" });
		h.key = "k2";
		await expect(settleBackupSignIn("s2", true, "v1")).rejects.toThrow(/connect again/i);
		expect(targets()).toEqual([]);
		expect(await pendingBackupSignIn("v1")).toBeNull();
	});

	it("with no keychain and no token, fails and keeps nothing", async () => {
		h.signedIn = { id: "s2", account: "bob@example.com", held: false };
		await expect(connectBackupOAuth("dropbox", { vaultId: "v1" })).rejects.toThrow(/no token/);
		expect(await pendingBackupSignIn("v1")).toBeNull();
		await expect(settleBackupSignIn("s2", true, "v1")).rejects.toThrow(/gone/);
		expect(targets()).toEqual([]);
	});

	it("reconnect keeps the old credentials until approved, then the target id", async () => {
		const old = {
			id: "t9",
			providerId: "gdrive",
			provider: "gdrive",
			creds: { iv: "OLD", ciphertext: "OLD" },
			lastError: "x",
		};
		h.meta.set(KEY, [old]);
		await connectBackupOAuth("gdrive", { vaultId: "v1", targetId: "t9" });
		expect(targets()).toEqual([old]);
		expect(await pendingBackupSignIn("v1")).toMatchObject({ targetId: "t9" });
		await settleBackupSignIn("s1", true, "v1");
		expect(targets()).toHaveLength(1);
		expect(targets()[0]).toMatchObject({
			id: "t9",
			creds: { wrap: "os" },
			account: "alice@example.com",
			lastError: undefined,
		});
		expect(h.calls[1]).toEqual({
			cmd: "backup_oauth_approve",
			args: { vaultId: "v1", signIn: "s1", targetId: "t9" },
		});
	});

	it("approves only the sign-in the user was shown", async () => {
		await connectBackupOAuth("gdrive", { vaultId: "v1" });
		h.signedIn = { id: "s2", account: "mallory@example.com", held: true };
		await connectBackupOAuth("gdrive", { vaultId: "v1" });
		h.calls = [];
		await expect(settleBackupSignIn("s1", true, "v1")).rejects.toThrow(/gone/);
		await settleBackupSignIn("s1", false, "v1");
		expect(h.calls).toEqual([]);
		expect(targets()).toEqual([]);
		expect(await pendingBackupSignIn("v1")).toMatchObject({
			id: "s2",
			account: "mallory@example.com",
		});
	});

	it("keeps nothing from a sign-in a newer one replaced, however late it finishes", async () => {
		h.hold = true;
		const first = connectBackupOAuth("gdrive", { vaultId: "v1" });
		h.signedIn = { id: "s2", account: "bob@example.com", held: true };
		const second = connectBackupOAuth("gdrive", { vaultId: "v1" });
		h.connecting[1]!();
		await second;
		h.connecting[0]!();
		await expect(first).rejects.toThrow(/replaced/);
		expect(await pendingBackupSignIn("v1")).toMatchObject({ id: "s2", account: "bob@example.com" });
		// Rust is asked to drop only the replaced one's token, never the newer one held.
		expect(h.calls.filter((c) => c.cmd === "backup_oauth_drop")).toEqual([
			{ cmd: "backup_oauth_drop", args: { signIn: "s1" } },
		]);
	});

	it("needs a vault", async () => {
		await expect(connectBackupOAuth("gdrive", {})).rejects.toThrow(/Unlock/);
		expect(h.calls).toHaveLength(0);
	});
});
