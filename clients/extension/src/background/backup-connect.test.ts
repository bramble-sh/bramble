import {
	type BackupTargetConfig,
	FOREIGN_CREDS_ERROR,
	type PendingSignIn,
} from "@core/backup/config";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageEnvelope, MessageHandler } from "./router";

// The sign-in waiting for approval is the one the user is shown, and approving names it: a
// sign-in that finishes later, or one begun again, can't take its place under the user's click.

const h = vi.hoisted(() => ({
	handlers: new Map<string, MessageHandler>(),
	session: new Map<string, unknown>(),
	meta: new Map<string, unknown>(),
	/** The account each sign-in ends with, in the order they ask. */
	accounts: [] as string[],
	/** With `hold`, each sign-in waits here until the test lets it finish. */
	hold: false,
	waiting: [] as (() => void)[],
	/** What the vault's key makes of a sign-in's credentials. */
	opens: "yes" as "yes" | "no" | "locked",
}));

vi.mock("../platform-api", () => ({
	api: {
		identity: {
			getRedirectURL: () => "https://ext.chromiumapp.org/",
			launchWebAuthFlow: async ({ url }: { url: string }) =>
				`https://ext.chromiumapp.org/?code=c&state=${new URL(url).searchParams.get("state")}`,
		},
		runtime: { getPlatformInfo: async () => ({}) },
		tabs: {},
		storage: {
			session: {
				get: async (key: string) => ({ [key]: h.session.get(key) }),
				set: async (items: Record<string, unknown>) => {
					for (const [k, v] of Object.entries(items)) h.session.set(k, v);
				},
				remove: async (key: string) => void h.session.delete(key),
			},
		},
	},
}));
vi.mock("../storage", () => ({
	extensionStorage: {
		getMeta: async (k: string) => h.meta.get(k),
		setMeta: async (k: string, v: unknown) => void h.meta.set(k, v),
	},
}));
vi.mock("./backup", () => ({
	sealCreds: async (_vaultId: string, plaintext: string) => ({ iv: "IV", ciphertext: plaintext }),
	openCreds: async (_vaultId: string, creds: { ciphertext: string }) => {
		if (h.opens === "no") throw new Error(FOREIGN_CREDS_ERROR);
		return h.opens === "locked" ? null : { plaintext: creds.ciphertext };
	},
}));
vi.mock("./router", () => ({
	on: (type: string, handler: MessageHandler) => h.handlers.set(type, handler),
	extensionOnly: (fn: MessageHandler) => fn,
}));
vi.mock("./session", () => ({ getActiveVaultId: () => "v1", vaultLocked: () => false }));
vi.mock("@core/backup/oauth", async (importOriginal) => ({
	...(await importOriginal<typeof import("@core/backup/oauth")>()),
	generatePkce: async () => ({ verifier: "v", challenge: "c" }),
	exchangeCodeForTokens: async () => ({ refreshToken: "RT", accessToken: "AT" }),
	fetchOAuthAccount: () => {
		const account = h.accounts.shift();
		if (!account) throw new Error("no account queued");
		return new Promise<string>((resolve) => {
			if (h.hold) h.waiting.push(() => resolve(account));
			else resolve(account);
		});
	},
}));

await import("./backup-connect");

const send = (type: string, payload?: unknown) =>
	h.handlers.get(type)!(
		{ type, payload },
		{} as chrome.runtime.MessageSender,
	) as Promise<MessageEnvelope>;
const connect = () => send("BACKUP_OAUTH_CONNECT", { providerId: "dropbox" });
const shown = async () =>
	(await send("BACKUP_OAUTH_PENDING", { vaultId: "v1" })).data as PendingSignIn | null;
const settle = (id: string | undefined, use: boolean) =>
	send("BACKUP_OAUTH_SETTLE", { id, use, vaultId: "v1" });
const targets = () => (h.meta.get("backup.targets:v1") ?? []) as BackupTargetConfig[];
const signingInAs = (...accounts: string[]) => {
	h.accounts = accounts;
};

beforeEach(() => {
	h.session.clear();
	h.meta.clear();
	h.accounts = [];
	h.hold = false;
	h.waiting = [];
	h.opens = "yes";
});

describe("one-click sign-in (extension background)", () => {
	it("adds the target the user approved, named by the sign-in they were shown", async () => {
		signingInAs("alice@example.com");
		expect(await connect()).toEqual({ ok: true });
		const signIn = await shown();
		expect(signIn).toMatchObject({ provider: "dropbox", account: "alice@example.com" });
		expect(await settle(signIn!.id, true)).toEqual({ ok: true });
		expect(targets()).toMatchObject([{ provider: "dropbox", account: "alice@example.com" }]);
		expect(await shown()).toBeNull();
	});

	it("approves only the sign-in the user was shown, leaving a newer one for its own say", async () => {
		signingInAs("alice@example.com", "mallory@example.com");
		await connect();
		const first = await shown();
		await connect();
		expect(await settle(first!.id, true)).toMatchObject({ ok: false });
		expect(await settle(first!.id, false)).toEqual({ ok: true });
		expect(await settle(undefined, true)).toMatchObject({ ok: false });
		expect(targets()).toEqual([]);
		expect(await shown()).toMatchObject({ account: "mallory@example.com" });
	});

	it("asks to connect again when the vault's key changed before the approval", async () => {
		signingInAs("alice@example.com");
		const target = { id: "t1", provider: "dropbox", creds: { iv: "own", ciphertext: "good" } };
		h.meta.set("backup.targets:v1", [target]);
		await send("BACKUP_OAUTH_CONNECT", { providerId: "dropbox", targetId: "t1" });
		const { id } = (await shown())!;
		h.opens = "locked";
		expect(await settle(id, true)).toMatchObject({ ok: false });
		expect(await shown()).toMatchObject({ id });
		h.opens = "no";
		expect(await settle(id, true)).toMatchObject({
			ok: false,
			error: expect.stringMatching(/connect again/i),
		});
		expect(targets()).toEqual([target]);
		expect(await shown()).toBeNull();
	});

	it("keeps nothing from a sign-in a newer one replaced, however late it finishes", async () => {
		h.hold = true;
		signingInAs("alice@example.com", "bob@example.com");
		const first = connect();
		await vi.waitFor(() => expect(h.waiting).toHaveLength(1));
		const second = connect();
		await vi.waitFor(() => expect(h.waiting).toHaveLength(2));
		h.waiting[1]!();
		expect(await second).toEqual({ ok: true });
		h.waiting[0]!();
		expect(await first).toMatchObject({ ok: false, error: expect.stringMatching(/replaced/) });
		expect(await shown()).toMatchObject({ account: "bob@example.com" });
	});
});
