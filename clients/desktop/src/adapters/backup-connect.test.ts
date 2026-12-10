import type { BackupTargetConfig } from "@core/backup/config";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	calls: [] as { cmd: string; args: unknown }[],
	signedIn: { account: "alice@example.com", held: true } as {
		account: string;
		held: boolean;
		refreshToken?: string;
	},
	meta: new Map<string, unknown>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string, args: unknown) => {
		h.calls.push({ cmd, args });
		if (cmd === "backup_oauth_connect") return h.signedIn;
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
	desktopCrypto: {
		encryptWithVek: async (plaintext: string) => ({ iv: "IV", ciphertext: `sealed:${plaintext}` }),
	},
}));

const { connectBackupOAuth, pendingBackupSignIn, settleBackupSignIn } = await import(
	"./backup-connect"
);
const KEY = "backup.targets:v1";
const targets = () => (h.meta.get(KEY) ?? []) as BackupTargetConfig[];
const cmds = () => h.calls.map((c) => c.cmd);

beforeEach(async () => {
	await settleBackupSignIn(false, "v1");
	h.calls = [];
	h.signedIn = { account: "alice@example.com", held: true };
	h.meta = new Map();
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
			provider: "gdrive",
			account: "alice@example.com",
			targetId: undefined,
		});
		expect(await pendingBackupSignIn("v2")).toBeNull();

		await settleBackupSignIn(true, "v1");
		const [t] = targets();
		expect(t).toMatchObject({
			providerId: "gdrive",
			provider: "gdrive",
			creds: { wrap: "os" },
			account: "alice@example.com",
		});
		expect(h.calls[1]).toEqual({
			cmd: "backup_oauth_approve",
			args: { vaultId: "v1", targetId: t!.id },
		});
		expect(await pendingBackupSignIn("v1")).toBeNull();
	});

	it("drops a sign-in turned down, keeping nothing", async () => {
		await connectBackupOAuth("gdrive", { vaultId: "v1" });
		await settleBackupSignIn(false, "v1");
		expect(targets()).toEqual([]);
		expect(cmds()).toEqual(["backup_oauth_connect", "backup_oauth_drop"]);
		expect(await pendingBackupSignIn("v1")).toBeNull();
	});

	it("can't be approved for another vault", async () => {
		await connectBackupOAuth("gdrive", { vaultId: "v1" });
		await settleBackupSignIn(true, "v2");
		expect(h.meta.size).toBe(0);
		expect(cmds()).toEqual(["backup_oauth_connect"]);
		expect(await pendingBackupSignIn("v1")).not.toBeNull();
	});

	it("with no keychain, keeps the refresh token sealed under the vault key", async () => {
		h.signedIn = { account: "bob@example.com", held: false, refreshToken: "RT" };
		await connectBackupOAuth("dropbox", { vaultId: "v1" });
		expect(targets()).toEqual([]);
		await settleBackupSignIn(true, "v1");
		// With the provider it is for, so it can't be handed to another one.
		expect(targets()[0]!.creds).toEqual({
			iv: "IV",
			ciphertext: 'sealed:{"provider":"dropbox","origin":null,"secrets":{"refreshToken":"RT"}}',
		});
		expect(targets()[0]!.account).toBe("bob@example.com");
		expect(cmds()).toEqual(["backup_oauth_connect"]);
	});

	it("with no keychain and no token, fails and keeps nothing", async () => {
		h.signedIn = { account: "bob@example.com", held: false };
		await expect(connectBackupOAuth("dropbox", { vaultId: "v1" })).rejects.toThrow(/no token/);
		expect(await pendingBackupSignIn("v1")).toBeNull();
		await settleBackupSignIn(true, "v1");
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
		await settleBackupSignIn(true, "v1");
		expect(targets()).toHaveLength(1);
		expect(targets()[0]).toMatchObject({
			id: "t9",
			creds: { wrap: "os" },
			account: "alice@example.com",
			lastError: undefined,
		});
		expect(h.calls[1]).toEqual({
			cmd: "backup_oauth_approve",
			args: { vaultId: "v1", targetId: "t9" },
		});
	});

	it("needs a vault", async () => {
		await expect(connectBackupOAuth("gdrive", {})).rejects.toThrow(/Unlock/);
		expect(h.calls).toHaveLength(0);
	});
});
