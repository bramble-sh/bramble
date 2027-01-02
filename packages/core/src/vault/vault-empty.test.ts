import { describe, expect, it } from "vitest";
import { isVaultEmpty, readVaultContents } from "./vault-empty";

const empty = {
	entryCount: 0,
	fileCount: 0,
	quarantineRaw: null,
	rosterDevices: 1,
	hasAliasConfig: false,
	hasMailbox: false,
	backupTargets: 0,
};

describe("isVaultEmpty", () => {
	it("is empty with no entries, nothing set aside, no other device and no alias provider", () => {
		expect(isVaultEmpty(empty)).toBe(true);
	});

	it("is not empty with an entry", () => {
		expect(isVaultEmpty({ ...empty, entryCount: 1 })).toBe(false);
	});

	it("is not empty when another device syncs it, even with no entries", () => {
		expect(isVaultEmpty({ ...empty, rosterDevices: 2 })).toBe(false);
	});

	it("is not empty with a quarantined entry, which is kept forever", () => {
		const raw = JSON.stringify([{ id: "x", quarantinedAt: 1 }]);
		expect(isVaultEmpty({ ...empty, quarantineRaw: raw })).toBe(false);
	});

	it("treats an empty quarantine store as nothing set aside", () => {
		expect(isVaultEmpty({ ...empty, quarantineRaw: "[]" })).toBe(true);
	});

	it("treats an unreadable quarantine store as something set aside", () => {
		expect(isVaultEmpty({ ...empty, quarantineRaw: "not json" })).toBe(false);
	});

	it("is not empty with a file, even one whose entry is gone", () => {
		expect(isVaultEmpty({ ...empty, fileCount: 1 })).toBe(false);
	});

	it("is not empty with an alias provider configured", () => {
		expect(isVaultEmpty({ ...empty, hasAliasConfig: true })).toBe(false);
	});

	it("is not empty with a backup target, whose folder and sign-in would go with it", () => {
		expect(isVaultEmpty({ ...empty, backupTargets: 1 })).toBe(false);
	});

	it("is not empty with a mailbox account or a mailbox server of its own", () => {
		expect(isVaultEmpty({ ...empty, hasMailbox: true })).toBe(false);
	});
});

describe("readVaultContents", () => {
	function storage(meta: Record<string, unknown>, quarantine: string | null = null) {
		return {
			getMeta: async <T>(k: string) => meta[k] as T | undefined,
			readQuarantine: async () => quarantine,
		};
	}

	it("reads the roster, quarantine and alias config of that vault", async () => {
		const s = storage(
			{
				"sync.group:v1": { roster: { devices: [{ publicKey: "a" }, { publicKey: "b" }] } },
				"alias.config:v1": { provider: "addy" },
				"backup.targets:v1": [{ id: "t1" }, { id: "t2" }],
				"backup.targets:v2": [{ id: "t3" }],
			},
			"[]",
		);
		expect(await readVaultContents(s, "v1", 3, 2)).toEqual({
			entryCount: 3,
			fileCount: 2,
			quarantineRaw: "[]",
			rosterDevices: 2,
			hasAliasConfig: true,
			hasMailbox: false,
			backupTargets: 2,
		});
	});

	it("sees an alias provider through the device-local hint, where the live config is synced", async () => {
		const contents = await readVaultContents(storage({ "alias.configured:v1": true }), "v1", 0, 0);
		expect(contents.hasAliasConfig).toBe(true);
	});

	it("counts this device alone when the vault syncs with nothing", async () => {
		expect(await readVaultContents(storage({}), "v1", 0, 0)).toEqual({
			entryCount: 0,
			fileCount: 0,
			quarantineRaw: null,
			rosterDevices: 1,
			hasAliasConfig: false,
			hasMailbox: false,
			backupTargets: 0,
		});
	});

	describe("what the vault's own settings say", () => {
		const read = (settings: Record<string, unknown>) =>
			readVaultContents(
				storage({}),
				"v1",
				0,
				0,
				Object.fromEntries(
					Object.entries(settings).map(([k, value]) => [
						k,
						{ hlc: { wall: 1, counter: 0, node: "n" }, value },
					]),
				),
			);

		it("sees a mailbox account, which may be paid for, and a server of the user's own", async () => {
			expect((await read({ "pref.mailboxAccount": "1234" })).hasMailbox).toBe(true);
			const custom = { kind: "custom", url: "https://mail.example" };
			expect((await read({ "pref.mailbox": custom })).hasMailbox).toBe(true);
		});

		it("does not count the hosted mailbox with no account, nor one signed out of", async () => {
			expect((await read({ "pref.mailbox": { kind: "hosted" } })).hasMailbox).toBe(false);
			const out = await read({ "pref.mailbox": null, "pref.mailboxAccount": null });
			expect(out.hasMailbox).toBe(false);
		});

		it("sees an alias provider this device has no hint of yet", async () => {
			expect((await read({ "pref.aliasProvider": { provider: "addy" } })).hasAliasConfig).toBe(
				true,
			);
			expect((await read({ "pref.aliasProvider": null })).hasAliasConfig).toBe(false);
		});
	});
});
