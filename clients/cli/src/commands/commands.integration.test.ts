// Every command, run through a real session: core's vault code with the real crypto (the WASM build,
// the same Rust as the binary links natively), storage in memory, a scripted terminal. The binary's
// own tests (src-rust/tests/agent.rs) cover the same commands end to end through the agent.

import { readFileSync } from "node:fs";
import type { CryptoAdapter } from "@core/adapters/crypto";
import type { SyncEvent } from "@core/adapters/shell";
import type { StorageAdapter } from "@core/adapters/storage";
import { backupTargetsKeyFor } from "@core/backup/config";
import { savedAtKeyFor } from "@core/backup/on-save";
import { sealPortableVaultFile } from "@core/export/portable-vault";
import { createSyncBus } from "@core/sync/host/bus";
import {
	MAILBOX_ACCOUNT_PREF_KEY,
	MAILBOX_OFF_PREF_KEY,
	MAILBOX_PREF_KEY,
	type MailboxStatusRecord,
	mailboxStatusKey,
} from "@core/sync/mailbox";
import { accountKeyOf, parseAccountNumber } from "@core/sync/mailbox/protocol";
import { syncKeyFor } from "@core/sync/sync-keys";
import { bytesToBase64 } from "@core/util/bytes";
import { normalizeRecoveryCode } from "@core/vault/recovery-code";
import { parseTwoFactorSlot } from "@core/vault/two-factor-slot";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	findRecoverySlots,
	SLOT_KIND_RECOVERY,
	type Slot,
	verifierPrefix,
} from "@core/vault-format";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Host, setHost } from "../host";
import { i18nFor } from "../i18n";
import { VaultSession, WrongPasswordError } from "../session/session";
import { SELECTED_VAULT_KEY } from "../session/vaults";
import type { CliSync } from "../sync/host";
import { memoryStorage } from "../testing/memory-storage";
import { scriptedUi } from "../testing/scripted-ui";
import { wasmCrypto } from "../testing/wasm-crypto";
import { NeedsTerminal, type Ui } from "../ui";
import type { Context } from "./context";
import { runCommand } from "./index";

let crypto: CryptoAdapter;

beforeAll(async () => {
	crypto = await wasmCrypto();
});

const PW = "correct horse battery staple";

const id = (vault: unknown) => (vault as { id: string }).id;

/** A control character other than a newline, or a direction override: what could draw over
 * other lines on a terminal. */
const drawsOnTerminal = (text: string) =>
	[...text].some((c) => {
		const n = c.codePointAt(0) ?? 0;
		return (n < 0x20 && c !== "\n") || (n >= 0x7f && n < 0xa0) || c === "\u202e";
	});

function setup(ui: Ui = scriptedUi(), extra: Partial<Context> = {}, cryptoHere = crypto) {
	const storage = memoryStorage();
	const session = new VaultSession(storage, cryptoHere);
	const ctx = (more: Partial<Context> = {}): Context => ({
		session,
		storage,
		ui,
		i18n: i18nFor("en"),
		...extra,
		...more,
	});
	const run = async (command: string, args: unknown = {}, more: Partial<Context> = {}) =>
		(await runCommand(command, args, ctx(more))).data;
	return { storage, session, run, ctx };
}

describe("vaults", () => {
	it("tells listeners when a vault opens and locks, transitions only", async () => {
		const { run, session } = setup(scriptedUi(), { password: PW });
		const told: boolean[] = [];
		session.onVaultState((locked) => told.push(locked));
		await run("vault.create", { name: "Work" });
		await session.reload();
		await run("lock");
		await run("unlock", {});
		expect(told).toEqual([false, true, false]);
	});

	// A peer's edit to the vault left unlocked reloads it in the background (sync/host.ts).
	it("keeps the selection when the open vault reloads, so a command without --vault goes where it was selected", async () => {
		const { run, session } = setup(scriptedUi(), { password: PW });
		await run("vault.create", { name: "Alpha" });
		await run("vault.create", { name: "Shared" });
		await run("select", { vault: "alpha" });
		await session.reload();
		expect(await run("status")).toMatchObject({
			unlocked: { name: "Shared" },
			selected: { name: "Alpha" },
		});
		await run("add", { type: "note", name: "meant for alpha" });
		expect(await run("status")).toMatchObject({ unlocked: { name: "Alpha" } });
		expect(session.entries().map((e) => e.name)).toEqual(["meant for alpha"]);
	});

	it("stays locked when a reload that read the entries before the lock finishes after it", async () => {
		// The reload has its plaintexts, then waits here while the lock runs.
		let hold: Promise<void> | undefined;
		let reached = () => {};
		const slow: CryptoAdapter = {
			...crypto,
			decryptEntries: async (items) => {
				const out = await crypto.decryptEntries(items);
				if (hold) {
					reached();
					await hold;
				}
				return out;
			},
		};
		const { run, session } = setup(scriptedUi(), { password: PW }, slow);
		await run("vault.create", { name: "Work" });
		await run("add", { type: "note", name: "secret" });
		const told: boolean[] = [];
		session.onVaultState((locked) => told.push(locked));
		let release = () => {};
		hold = new Promise((r) => {
			release = r;
		});
		const decrypted = new Promise<void>((r) => {
			reached = r;
		});
		const reloading = session.reload();
		await decrypted;
		await run("lock");
		release();
		await reloading;
		expect(session.open).toBeUndefined();
		expect(await run("status")).toMatchObject({ unlocked: null });
		expect(told).toEqual([true]);
	});

	it("creates a vault without a terminal, with its emergency code, selected and unlocked", async () => {
		const { run } = setup(scriptedUi(), { password: PW });
		const made = await run("vault.create", { name: "Work" });
		expect((made.vault as { name: string }).name).toBe("Work");
		expect(made.emergencyCode).toMatch(/\S{8,}/);
		expect(await run("status")).toMatchObject({
			unlocked: { name: "Work" },
			selected: { name: "Work" },
		});
		expect(await run("vault.list")).toMatchObject({
			vaults: [{ name: "Work", selected: true, unlocked: true }],
		});
	});

	it("asks for the password twice on a terminal, and names the flag without one", async () => {
		const ui = scriptedUi(["Work", PW, PW]);
		const { run } = setup(ui);
		expect(await run("vault.create", {})).toMatchObject({ vault: { name: "Work" } });
		expect(ui.asked).toEqual(["Vault name (optional):", "New master password:", "Type it again:"]);
		await expect(setup().run("vault.create", {})).rejects.toThrow(/--master-password/);
		await expect(setup(scriptedUi(["", PW, "other"])).run("vault.create", {})).rejects.toThrow(
			/didn't match/,
		);
	});

	it("locks, refuses a wrong password, and unlocks by name", async () => {
		const { run } = setup(scriptedUi(), { password: PW });
		await run("vault.create", { name: "Home" });
		await run("lock");
		expect(await run("status")).toMatchObject({ unlocked: null });
		await expect(run("unlock", { vault: "home" }, { password: "wrong" })).rejects.toBeInstanceOf(
			WrongPasswordError,
		);
		expect(await run("unlock", { vault: "ho" })).toMatchObject({ vault: { name: "Home" } });
	});

	it("needs a choice between two vaults, which select or --vault makes", async () => {
		const { run } = setup(scriptedUi(), { password: PW });
		await run("vault.create", { name: "Alpha" });
		await run("vault.create", { name: "Beta" });
		await run("lock");
		await run("select", { vault: "alpha" });
		await run("unlock");
		expect(await run("status")).toMatchObject({ unlocked: { name: "Alpha" } });
		await run("add", { type: "note", name: "only in beta" }, { vault: "Beta" });
		expect(await run("status")).toMatchObject({
			unlocked: { name: "Beta" },
			selected: { name: "Beta" },
		});
	});

	it("calls a whole name ambiguous while another vault's name starts with it", async () => {
		const { run } = setup(scriptedUi(), { password: PW });
		await run("vault.create", { name: "Personal" });
		// Shared, and renamed by someone else to what a script calls Personal by.
		await run("vault.create", { name: "pers" });
		await expect(run("select", { vault: "pers" })).rejects.toThrow(
			/More than one vault matches "pers"; name it by number:\n {2}1 {2}Personal\n {2}2 {2}pers/,
		);
		await run("select", { vault: "persO" });
		expect(await run("status")).toMatchObject({ selected: { name: "Personal" } });
		await run("select", { vault: "2" });
		expect(await run("status")).toMatchObject({ selected: { name: "pers" } });
	});

	it("numbers the vaults, keeps a removed vault's number unused, and selects by number", async () => {
		const s = setup(scriptedUi(), { password: PW });
		for (const name of ["Personal", "Work", "Family"]) await s.run("vault.create", { name });
		await s.run("vault.remove", { vault: "2", yes: true });
		await s.run("vault.create", { name: "" });
		expect(await s.run("select", { vault: "3" })).toMatchObject({ vault: { name: "Family" } });
		await s.run("unlock", { vault: "4" });
		const listed = await runCommand("vault.list", {}, s.ctx());
		expect(listed.text).toBe(
			["  1  Personal", "  3  Family", "* 4  Vault 4   unlocked"].join("\n"),
		);
		expect(listed.data.vaults).toMatchObject([
			{ number: 1, name: "Personal", selected: false },
			{ number: 3, name: "Family", selected: false },
			{ number: 4, name: "Vault 4", selected: true, unlocked: true },
		]);
		await expect(s.run("select", { vault: "2" })).rejects.toThrow('No vault called "2"');
	});

	it("keeps its own selection, never writing the desktop app's open vault, but starts from it", async () => {
		const s = setup(scriptedUi(), { password: PW });
		const work = id((await s.run("vault.create", { name: "Work" })).vault);
		const home = id((await s.run("vault.create", { name: "Home" })).vault);
		// As in the desktop app's folder, with the app in Work and nothing selected here.
		await s.storage.setMeta("active-vault", work);
		await s.storage.removeMeta(SELECTED_VAULT_KEY);
		expect(await s.run("status")).toMatchObject({ selected: { name: "Work" } });
		await s.run("select", { vault: "Home" });
		await s.run("unlock", { vault: "Home" });
		expect(await s.storage.getMeta("active-vault")).toBe(work);
		expect(await s.storage.getMeta(SELECTED_VAULT_KEY)).toBe(home);
		expect(await s.run("status")).toMatchObject({ selected: { name: "Home" } });
	});

	it("removes a vault from this device, after its name is typed or with --yes", async () => {
		const ui = scriptedUi(["Wrong name"]);
		const { run, storage } = setup(ui, { password: PW });
		const { vault } = (await run("vault.create", { name: "Gone" })) as { vault: { id: string } };
		await expect(run("vault.remove", { vault: "Gone" })).rejects.toThrow(/didn't match/);
		await run("vault.remove", { vault: "Gone", yes: true });
		expect(storage.vaults.has(vault.id)).toBe(false);
		expect(await run("vault.list")).toEqual({ vaults: [] });
		await expect(run("status")).resolves.toMatchObject({ unlocked: null, selected: null });
	});

	it("removes no vault in the desktop app's folder, and says to remove it in the app", async () => {
		const shared = { where: async () => ({ dataDir: "/app", sharedWithDesktop: true }) };
		const { run } = setup(scriptedUi(), { password: PW, ...shared });
		await run("vault.create", { name: "Work" });
		await expect(run("vault.remove", { vault: "Work", yes: true })).rejects.toThrow(
			/desktop app's vaults: remove one in the app.*Nothing was removed/,
		);
		expect(await run("vault.list")).toMatchObject({ vaults: [{ name: "Work" }] });
	});

	it("creates a vault from a backup file, with the password it was backed up with", async () => {
		const first = setup(scriptedUi(), { password: PW });
		const { vault } = (await first.run("vault.create", { name: "Original" })) as {
			vault: { id: string };
		};
		await first.run("add", { type: "note", name: "kept", notes: "from the backup" });
		const backup = first.storage.vaults.get(vault.id) as Uint8Array;

		setHost({
			invoke: async (command: string, argsJson: string) => {
				const args = JSON.parse(argsJson) as { path: string; offset: number; length: number };
				if (args.path !== "/backups/vault.bramble") throw new Error("not granted");
				if (command === "fs_stat") return JSON.stringify({ size: backup.length });
				if (command === "fs_read") return backup.subarray(args.offset, args.offset + args.length);
				throw new Error(command);
			},
		} as unknown as Host);
		try {
			const second = setup(scriptedUi(), { password: "wrong" });
			await expect(
				second.run("vault.create", { name: "Restored", backupFile: "/backups/vault.bramble" }),
			).rejects.toBeInstanceOf(WrongPasswordError);
			const made = await second.run(
				"vault.create",
				{ name: "Restored", backupFile: "/backups/vault.bramble" },
				{ password: PW },
			);
			expect(made).toMatchObject({ vault: { name: "Restored" }, attachmentsNotKept: 0 });
			expect(await second.run("get", { entry: "kept", field: "notes" })).toMatchObject({
				value: "from the backup",
			});
		} finally {
			setHost(undefined);
		}
	});
});

describe("entries", () => {
	async function withVault() {
		const s = setup(scriptedUi(), { password: PW });
		await s.run("vault.create", { name: "V" });
		return s;
	}

	it("adds a login, then finds, reads and changes it by field", async () => {
		const { run, ctx } = await withVault();
		const added = (await run("add", {
			type: "login",
			name: "GitHub",
			username: "me@example.com",
			urls: ["https://github.com"],
			generate: true,
			tags: ["work"],
		})) as { entry: { id: string; fields: Record<string, string> } };
		const generated = added.entry.fields.password as string;
		expect(generated.length).toBeGreaterThanOrEqual(16);

		expect(await run("list")).toMatchObject({
			entries: [{ name: "GitHub", type: "login", detail: "me@example.com  https://github.com" }],
		});
		expect(await run("search", { query: "example.com" })).toMatchObject({
			entries: [{ name: "GitHub" }],
		});
		expect(await run("search", { query: "#work" })).toMatchObject({
			entries: [{ name: "GitHub" }],
		});
		expect(await run("search", { query: "nothing like it" })).toMatchObject({ entries: [] });
		expect(await run("get", { entry: "git", field: "password" })).toMatchObject({
			value: generated,
		});
		expect(await run("get", { entry: added.entry.id, field: "username" })).toMatchObject({
			value: "me@example.com",
		});

		await run("edit", {
			entry: "GitHub",
			set: ["password=s3cret", "Recovery email=alt@example.com"],
		});
		expect(await run("get", { entry: "GitHub", field: "password" })).toMatchObject({
			value: "s3cret",
		});
		expect(await run("get", { entry: "GitHub", field: "urls" })).toMatchObject({
			value: "https://github.com",
		});
		expect(await run("get", { entry: "GitHub", field: "recovery email" })).toMatchObject({
			value: "alt@example.com",
		});
		await expect(run("get", { entry: "GitHub", field: "nope" })).rejects.toThrow(/no field "nope"/);

		const whole = await runCommand("get", { entry: "GitHub" }, ctx());
		expect(whole.data).toMatchObject({
			entry: { name: "GitHub", urls: ["https://github.com"], fields: { password: "s3cret" } },
		});
		expect(whole.text).toContain("Password        ••••••••  (--password)");
		expect(whole.text).toContain("Recovery email  alt@example.com");
		expect(whole.text).not.toContain("s3cret");
	});

	it("says when the field a flag asks for isn't there", async () => {
		const { run } = await withVault();
		await run("add", { type: "login", name: "Plain", password: "x" });
		await run("add", { type: "note", name: "Wifi", notes: "1234" });
		await expect(run("get", { entry: "Plain", field: "totp" })).rejects.toThrow(
			"Plain has no 2FA code.",
		);
		await expect(run("get", { entry: "Wifi", field: "urls" })).rejects.toThrow(
			"Wifi has no website.",
		);
		await expect(run("get", { entry: "Wifi", field: "password" })).rejects.toThrow(
			"Wifi has no password.",
		);
	});

	it("gives a login's 2FA code, and says when there is none", async () => {
		const { run } = await withVault();
		await run("add", { type: "login", name: "Bank", password: "x", totp: "JBSWY3DPEHPK3PXP" });
		await run("add", { type: "login", name: "Plain", password: "x" });
		const code = await run("totp", { entry: "Bank" });
		expect(code.code).toMatch(/^\d{6}$/);
		expect(code.secondsLeft).toBeGreaterThan(0);
		await expect(run("totp", { entry: "Plain" })).rejects.toThrow(/no 2FA code/);
	});

	it("refuses an ambiguous name and lists what matched", async () => {
		const { run } = await withVault();
		await run("add", { type: "note", name: "Server A" });
		await run("add", { type: "note", name: "Server B" });
		await expect(run("get", { entry: "serv" })).rejects.toThrow(/Server A \(.+\)\n {2}Server B/);
	});

	it("deletes only once confirmed, by a terminal or by --yes", async () => {
		const ui = scriptedUi(["n"]);
		const s = setup(ui, { password: PW });
		await s.run("vault.create", { name: "V" });
		await s.run("add", { type: "note", name: "Keep me" });
		expect(await s.run("rm", { entry: "Keep me" })).toEqual({ deleted: false });
		await expect(s.run("rm", { entry: "Keep me" }, { ui: scriptedUi() })).rejects.toBeInstanceOf(
			NeedsTerminal,
		);
		expect(await s.run("rm", { entry: "Keep me", yes: true })).toMatchObject({ deleted: true });
		expect((await s.run("list")).entries).toEqual([]);
	});

	it("opens a locked vault for any command, asking on a terminal up to three times", async () => {
		const s = await withVault();
		await s.run("add", { type: "note", name: "n" });
		await s.run("lock");
		const ui = scriptedUi(["no", "still no", PW]);
		expect(await s.run("list", {}, { ui, password: undefined })).toMatchObject({
			entries: [{ name: "n" }],
		});
		expect(ui.said).toEqual([
			"Incorrect master password. Try again.",
			"Incorrect master password. Try again.",
			"V: 1 entry",
		]);
	});

	it("rejects malformed arguments before doing anything", async () => {
		const { run } = await withVault();
		await expect(run("add", { type: "card", name: "Visa" })).rejects.toThrow(
			/Bad arguments for add/,
		);
		await expect(run("nope")).rejects.toThrow(/Unknown command/);
	});
});

describe("config", () => {
	it("keeps when the vault was unlocked through a reload, and starts over at an unlock", async () => {
		const { run, session } = setup(scriptedUi(), { password: PW });
		vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
		try {
			await run("vault.create", { name: "V" });
			vi.setSystemTime(2_000);
			await session.reload();
			await run("unlock", {});
			expect(session.unlockedAt).toBe(1_000);
			await run("lock");
			expect(session.unlockedAt).toBeUndefined();
			await run("unlock", {});
			expect(session.unlockedAt).toBe(2_000);
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows, reads and sets the idle lock, within its bounds, under the CLI's own key", async () => {
		const { run, storage } = setup();
		expect(await run("config")).toEqual({
			config: {
				"idle-lock": 15,
				"max-unlock": "off",
				"password-echo": "*",
				language: "auto",
			},
		});
		expect(await run("config", { key: "idle-lock", value: "30" })).toEqual({
			key: "idle-lock",
			value: 30,
		});
		expect(await storage.getMeta("cli.idleLockMinutes")).toBe(30);
		expect(await run("config", { key: "idle-lock" })).toEqual({ key: "idle-lock", value: 30 });
		for (const bad of ["0", "1441", "2.5", "soon"]) {
			await expect(run("config", { key: "idle-lock", value: bad })).rejects.toThrow(
				"idle-lock takes whole minutes from 1 to 1440.",
			);
		}
		await expect(run("config", { key: "constructor" })).rejects.toThrow(
			'There\'s no setting called "constructor". Settings: idle-lock, max-unlock, password-echo, language.',
		);
	});

	it("sets the longest a vault stays open, off by default, and says when an open one keeps its own", async () => {
		const { run, storage, ctx } = setup(scriptedUi(), { password: PW });
		await run("vault.create", { name: "V" });
		/** `maxUnlock` is what the agent says the open vault is under, in seconds. */
		const text = async (value: string, maxUnlock?: number) =>
			(await runCommand("config", { key: "max-unlock", value }, ctx({ maxUnlock }))).text;
		expect(await run("config", { key: "max-unlock" })).toEqual({ key: "max-unlock", value: "off" });
		expect(await text("60")).toBe("max-unlock is 60 minutes.");
		expect(await storage.getMeta("cli.maxUnlockMinutes")).toBe(60);
		expect(await text("30", 3600)).toBe("max-unlock is 30 minutes.");
		const kept = "The open vault keeps its shorter limit until it's unlocked again.";
		expect(await text("90", 1800)).toBe(`max-unlock is 90 minutes.\n${kept}`);
		expect(await text("60", 1800)).toBe(`max-unlock is 60 minutes.\n${kept}`);
		expect(await text("OFF", 1800)).toBe(`max-unlock is off.\n${kept}`);
		expect(await storage.getMeta("cli.maxUnlockMinutes")).toBe("off");
		for (const bad of ["0", "1441", "2.5", "never"]) {
			await expect(run("config", { key: "max-unlock", value: bad })).rejects.toThrow(
				"max-unlock takes whole minutes from 1 to 1440, or off.",
			);
		}
	});

	it("sets what shows for each character of a password, a star by default, or nothing", async () => {
		const { run, storage, ctx } = setup();
		const text = async (value: string) =>
			(await runCommand("config", { key: "password-echo", value }, ctx())).text;
		expect(await run("config", { key: "password-echo" })).toEqual({
			key: "password-echo",
			value: "*",
		});
		for (const echo of ["XXX", "•", "🌿", "- ", "8 letter"]) {
			expect(await text(echo)).toBe(`password-echo is ${echo}.`);
			expect(await storage.getMeta("cli.passwordEcho")).toBe(echo);
		}
		expect(await text("OFF")).toBe("password-echo is off.");
		expect(await storage.getMeta("cli.passwordEcho")).toBe("off");
		// Too long, nothing at all, only a mark that takes no cell, and what could move the cursor.
		for (const bad of ["nine char", "", "\u200b", "a\tb", "\u001b[2J"]) {
			await expect(run("config", { key: "password-echo", value: bad })).rejects.toThrow(
				"password-echo takes 1 to 8 characters, or off.",
			);
		}
		expect(await storage.getMeta("cli.passwordEcho")).toBe("off");
		await storage.setMeta("cli.passwordEcho", "\u001b[2J");
		expect((await run("config", { key: "password-echo" })).value).toBe("*");
	});

	it("sets the language to a shipped one, by code or the language alone, or back to auto", async () => {
		const { run, storage } = setup();
		expect(await run("config", { key: "language" })).toEqual({ key: "language", value: "auto" });
		for (const [typed, stored] of [
			["de", "de"],
			["pt", "pt-BR"],
			["PT_br", "pt-BR"],
			["es-419", "es"],
			["Deutsch", "de"],
			["한국어", "ko"],
			["auto", "auto"],
		]) {
			expect(await run("config", { key: "language", value: typed })).toEqual({
				key: "language",
				value: stored,
			});
			expect(await storage.getMeta("cli.language")).toBe(stored);
		}
		await expect(run("config", { key: "language", value: "ja" })).rejects.toThrow(
			'There\'s no language called "ja". Languages: auto, en, de, es, fr, pt-BR, it, ko, bn, ru, zh-Hans, ar, fa, he.',
		);
		// Edited by hand to something it doesn't take: read as auto, not obeyed.
		await storage.setMeta("cli.language", "klingon");
		expect(await run("config", { key: "language" })).toEqual({ key: "language", value: "auto" });
	});

	it("lists every setting with its value and what it can be, lined up", async () => {
		const { ctx } = setup();
		const { text } = await runCommand("config", {}, ctx());
		expect(text.split("\n")).toEqual([
			"idle-lock      15 minutes  How long an unlocked vault stays open with nothing asked of it (1 to 1440)",
			"max-unlock     off         The longest a vault stays open after it's unlocked, even in use (1 to 1440, or off)",
			"password-echo  *           What shows for each character of a password as you type it (1 to 8 characters, or off)",
			"language       auto        The language bramble speaks; auto follows the terminal's (auto, en, de, es, fr, pt-BR, it, ko, bn, ru, zh-Hans, ar, fa, he)",
		]);
	});
});

/** The agent's file commands, over files held here: only these paths exist, as only granted ones
 * reach the TypeScript side. */
function fakeFiles(files: Map<string, Uint8Array>, calls: { command: string; args: never }[] = []) {
	setHost({
		invoke: async (command: string, argsJson: string, bytes?: Uint8Array) => {
			const args = JSON.parse(argsJson);
			calls.push({ command, args: args as never });
			const file = files.get(args.path);
			const write = (content: Uint8Array) => {
				if (files.has(args.path) && !args.replace) throw new Error(`${args.path} already exists`);
				files.set(args.path, content);
				return JSON.stringify({ size: content.length });
			};
			switch (command) {
				case "fs_stat":
					if (!file) throw new Error("not granted");
					return JSON.stringify({ size: file.length });
				case "fs_read":
					if (!file) throw new Error("not granted");
					return file.subarray(args.offset, args.offset + args.length);
				case "fs_exists":
					return JSON.stringify({ exists: files.has(args.path) });
				case "fs_write":
					return write(bytes as Uint8Array);
				case "fs_save_kdbx":
					return write(new Uint8Array([1]));
			}
			throw new Error(command);
		},
	} as unknown as Host);
}

describe("import and export", () => {
	const text = (s: string) => new TextEncoder().encode(s);
	const bitwarden = (items: unknown[]) => text(JSON.stringify({ encrypted: false, items }));
	const login = (name: string, uri: string, username: string, password: string) => ({
		type: 1,
		name,
		login: { uris: [{ uri }], username, password },
	});

	async function withVault(ui: Ui = scriptedUi()) {
		const s = setup(ui, { password: PW });
		await s.run("vault.create", { name: "V" }, { ui: scriptedUi() });
		return s;
	}

	afterEach(() => setHost(undefined));

	it("imports another manager's export, tagged with the day, leaving out what is already there", async () => {
		fakeFiles(
			new Map([
				[
					"/in/bw.json",
					bitwarden([
						login("GitHub", "https://github.com", "me", "pw1"),
						{ type: 2, name: "Wifi", notes: "the code", secureNote: { type: 0 } },
					]),
				],
			]),
		);
		const { run } = await withVault();
		const first = await run("import", { file: "/in/bw.json", from: "bitwarden" });
		expect(first).toMatchObject({
			from: "bitwarden",
			imported: 2,
			byType: { login: 1, note: 1 },
			alreadyThere: 0,
		});
		expect(first.tag).toMatch(/^imported-\d{4}-\d\d-\d\d-\d{4}$/);
		expect(await run("search", { query: `#${first.tag}` })).toMatchObject({
			entries: [{ name: "GitHub" }, { name: "Wifi" }],
		});
		const repeat = await run("import", { file: "/in/bw.json", from: "bitwarden" });
		expect(repeat).toMatchObject({ imported: 0, alreadyThere: 2, tag: null });
	});

	it("holds back a look-alike unless asked for, and asks a terminal", async () => {
		fakeFiles(
			new Map([
				["/in/bw.json", bitwarden([login("Old GitHub", "https://github.com/login", "me", "pw1")])],
			]),
		);
		const existing = { type: "login", name: "GitHub", username: "me", password: "pw1" };
		const quiet = await withVault();
		await quiet.run("add", { ...existing, urls: ["https://github.com"] });
		expect(await quiet.run("import", { file: "/in/bw.json", from: "bitwarden" })).toMatchObject({
			imported: 0,
			similarLeftOut: 1,
		});
		expect(
			await quiet.run("import", { file: "/in/bw.json", from: "bitwarden", similar: true }),
		).toMatchObject({ imported: 1, similarLeftOut: 0 });

		const ui = scriptedUi(["y"]);
		const asked = await withVault(ui);
		await asked.run("add", { ...existing, urls: ["https://github.com"] }, { ui: scriptedUi() });
		expect(await asked.run("import", { file: "/in/bw.json", from: "bitwarden" })).toMatchObject({
			imported: 1,
		});
		expect(ui.asked).toEqual([
			"1 entry looks like one already in V, in another app's shape. Add it too? [y/N]",
		]);
	});

	it("tells the app by the file's name, picks it at a terminal, and says what to pass without one", async () => {
		const csv =
			"url,username,password,httpRealm,formActionOrigin,guid,timeCreated,timeLastUsed,timePasswordChanged\nhttps://example.com,me,pw,,,{1},1,1,1\n";
		fakeFiles(new Map([["/in/logins.csv", text(csv)]]));
		const { run } = await withVault();
		await expect(run("import", { file: "/in/logins.csv" })).rejects.toThrow(
			"`bramble import <file> --from <app>`",
		);
		const ui = scriptedUi(["Firefox"]);
		expect(await run("import", { file: "/in/logins.csv" }, { ui })).toMatchObject({
			from: "firefox",
			imported: 1,
		});
		expect(ui.asked).toEqual(["Which app is it from?"]);
		expect(ui.said).toEqual([
			"Tip: run this directly with `bramble import /in/logins.csv --from firefox`",
		]);
	});

	it("imports a Bramble export with the password it was saved under", async () => {
		const shared = [
			{ type: "note" as const, name: "Shared", notes: "x", createdAt: 1, updatedAt: 1 },
		];
		fakeFiles(new Map([["/in/x.bramble", await sealPortableVaultFile(crypto, shared, "file pw")]]));
		const { run } = await withVault();
		await expect(run("import", { file: "/in/x.bramble", filePassword: "nope" })).rejects.toThrow(
			"That password didn't open the file.",
		);
		expect(await run("import", { file: "/in/x.bramble", filePassword: "file pw" })).toMatchObject({
			from: "bramble",
			imported: 1,
		});
		expect(await run("get", { entry: "Shared", field: "notes" })).toMatchObject({ value: "x" });
	});

	it("saves a backup that makes the same vault again, never over a file unasked", async () => {
		const files = new Map<string, Uint8Array>();
		fakeFiles(files);
		const { run } = await withVault();
		await run("add", { type: "note", name: "kept", notes: "in the backup" });
		expect(await run("export", { file: "/out/v.bramble" })).toMatchObject({
			format: "bramble",
			entries: 1,
		});
		await expect(run("export", { file: "/out/v.bramble" })).rejects.toBeInstanceOf(NeedsTerminal);
		await run("export", { file: "/out/v.bramble", force: true });
		const again = setup(scriptedUi(), { password: PW });
		await again.run("vault.create", { name: "Again", backupFile: "/out/v.bramble" });
		expect(await again.run("get", { entry: "kept", field: "notes" })).toMatchObject({
			value: "in the backup",
		});
	});

	it("exports to KeePass after the master password again, under the file's own password", async () => {
		const calls: { command: string; args: never }[] = [];
		fakeFiles(new Map(), calls);
		const s = await withVault();
		await s.run("add", { type: "note", name: "n", notes: "secret" });
		const saved = () => calls.filter((c) => c.command === "fs_save_kdbx");
		await expect(
			s.run("export", { file: "/out/v.kdbx", filePassword: "fp" }, { password: "wrong" }),
		).rejects.toBeInstanceOf(WrongPasswordError);
		expect(saved()).toHaveLength(0);

		const ui = scriptedUi([PW, "fp", "fp"]);
		expect(
			await s.run("export", { file: "/out/v.kdbx" }, { ui, password: undefined }),
		).toMatchObject({
			format: "kdbx",
			entries: 1,
		});
		expect(ui.asked).toEqual([
			"Master password for V, to export it:",
			"Password for the KeePass file:",
			"Type it again:",
		]);
		const call = saved()[0]?.args as unknown as {
			password: string;
			entries: { strings: { value: string }[] }[];
		};
		expect(call.password).toBe("fp");
		expect(call.entries[0]?.strings.some((f) => f.value === "secret")).toBe(true);
	});
});

// The desktop app, sharing the folder, backs up after these (core's backup/on-save).
describe("saves noted for the desktop app's backups", () => {
	async function withTarget() {
		const s = setup(scriptedUi(), { password: PW });
		const vaultId = id((await s.run("vault.create", { name: "V" })).vault);
		s.storage.meta.set(backupTargetsKeyFor(vaultId), [{ id: "t", frequency: "off", onSave: true }]);
		/** Whether a save was noted since the last call. */
		const noted = () => s.storage.meta.delete(savedAtKeyFor(vaultId));
		return { ...s, noted };
	}

	afterEach(() => setHost(undefined));

	it("notes what is added, changed or imported", async () => {
		const items = [{ type: 2, name: "Wifi", notes: "the code", secureNote: { type: 0 } }];
		const file = JSON.stringify({ encrypted: false, items });
		fakeFiles(new Map([["/in/bw.json", new TextEncoder().encode(file)]]));
		const { run, noted } = await withTarget();
		expect(noted()).toBe(false);
		await run("add", { type: "note", name: "Door" });
		expect(noted()).toBe(true);
		await run("edit", { entry: "Door", set: ["notes=1234"] });
		expect(noted()).toBe(true);
		await run("import", { file: "/in/bw.json", from: "bitwarden" });
		expect(noted()).toBe(true);
	});

	it("notes nothing for a read, an edit that changed nothing or a deletion", async () => {
		const { run, noted } = await withTarget();
		await run("add", { type: "note", name: "Door", notes: "1234" });
		expect(noted()).toBe(true);
		await run("get", { entry: "Door", field: "notes" });
		await run("edit", { entry: "Door", set: ["notes=1234"] });
		await run("rm", { entry: "Door", yes: true });
		expect(noted()).toBe(false);
	});
});

describe("vault create --import", () => {
	const FIXTURES = `${process.cwd()}/../extension/src/fixtures/imports`;
	const proton = "/in/Proton Pass_export.zip";
	afterEach(() => setHost(undefined));

	/** Whether `code` opens the vault `id` holds: its emergency-code slot's verifier, as the apps'
	 * verifyRecoveryCode checks one. */
	async function codeOpens(storage: { vaults: Map<string, Uint8Array> }, id: string, code: string) {
		const blob = decodeVaultBlob(storage.vaults.get(id) as Uint8Array);
		const [slot] = findRecoverySlots(blob);
		if (!slot) return { opens: false, salt: "" };
		const opens = await crypto.verifyPasswordSlot({
			password: normalizeRecoveryCode(code),
			saltB64: bytesToBase64(slot.salt),
			slotIdB64: bytesToBase64(slot.slotId),
			verifierB64: bytesToBase64(slot.verifier),
			magicVersion: verifierPrefix(),
		});
		return { opens, salt: bytesToBase64(slot.salt) };
	}

	it("makes a vault of each of an export's vaults, under one master password and one code", async () => {
		fakeFiles(new Map([[proton, readFileSync(`${FIXTURES}/protonpass-vaults.zip`)]]));
		const { run, storage } = setup(scriptedUi(), { password: PW });
		const made = (await run("vault.create", { importFile: proton, from: "protonpass" })) as {
			vaults: { vault: { id: string; name: string }; imported: number }[];
			emergencyCode: string;
			tag: string;
			attachmentsNotKept: number;
			vault: { name: string };
		};
		// The export's empty vault and its vault of trash make nothing.
		expect(made.vaults.map((v) => [v.vault.name, v.imported])).toEqual([
			["Personal", 1],
			["Work", 1],
			["家族", 1],
			["Personal", 2],
		]);
		expect(made.attachmentsNotKept).toBe(3);
		const salts = new Set<string>();
		for (const { vault } of made.vaults) {
			const { opens, salt } = await codeOpens(storage, vault.id, made.emergencyCode);
			expect(opens).toBe(true);
			salts.add(salt);
		}
		// One code, a slot of its own in each vault.
		expect(salts.size).toBe(4);

		// The last one made is selected and open, holding its own entries under the import's tag.
		expect(await run("search", { query: `#${made.tag}` })).toMatchObject({
			entries: [{ name: "Forum" }, { name: "Library" }],
		});
		const [personal, work] = made.vaults;
		await run("unlock", { vault: work?.vault.id });
		expect(await run("list")).toMatchObject({ entries: [{ name: "youtube.com" }] });
		await run("unlock", { vault: personal?.vault.id });
		expect(await run("list")).toMatchObject({ entries: [{ name: "Test" }] });
	});

	it("leaves out the vaults --skip-vault names, every one of a repeated name", async () => {
		fakeFiles(new Map([[proton, readFileSync(`${FIXTURES}/protonpass-vaults.zip`)]]));
		const { run } = setup(scriptedUi(), { password: PW });
		await expect(
			run("vault.create", { importFile: proton, from: "protonpass", skipVault: ["Shared"] }),
		).rejects.toThrow(
			"The export has no vault called Shared. Its vaults: Personal, Work, 家族, Personal.",
		);
		const made = await run("vault.create", {
			importFile: proton,
			from: "protonpass",
			skipVault: ["personal", "家族"],
		});
		// One left: it keeps the export's name, and its files are the only ones counted.
		expect(made).toMatchObject({
			vaults: [{ vault: { name: "Work" }, imported: 1 }],
			attachmentsNotKept: 1,
		});
		await expect(
			run("vault.create", {
				importFile: proton,
				from: "protonpass",
				skipVault: ["Personal", "Work", "家族"],
			}),
		).rejects.toThrow("Every vault in the export was left out, so nothing was created.");
	});

	it("asks a terminal which vaults to make, then the master password twice", async () => {
		fakeFiles(new Map([[proton, readFileSync(`${FIXTURES}/protonpass-vaults.zip`)]]));
		const ui = scriptedUi(["Proton Pass", "n", "y", "n", "y", "n", PW, PW]);
		const { run } = setup(ui);
		const made = await run("vault.create", { importFile: proton }, { ui });
		expect(made).toMatchObject({
			from: "proton-pass",
			vaults: [
				{ vault: { name: "Personal" }, imported: 1 },
				{ vault: { name: "家族" }, imported: 1 },
			],
		});
		expect(ui.asked).toEqual([
			"Which app is it from?",
			"Make a vault of each? [y/N]",
			"Make a vault of Personal (1 entry)? [y/N]",
			"Make a vault of Work (1 entry)? [y/N]",
			"Make a vault of 家族 (1 entry)? [y/N]",
			"Make a vault of Personal (2 entries)? [y/N]",
			"New master password:",
			"Type it again:",
		]);
		expect(ui.said[0]).toBe(
			"Tip: run this directly with `bramble vault create --import '/in/Proton Pass_export.zip' --from proton-pass`",
		);
		expect(ui.said[1]).toBe(
			"This export has 4 vaults:\n  Personal  1 entry\n  Work  1 entry\n  家族  1 entry\n  Personal  2 entries",
		);
	});

	it("names a vault from an export without vaults by --name, and refuses --name for several", async () => {
		const bw = new TextEncoder().encode(
			JSON.stringify({
				encrypted: false,
				items: [{ type: 1, name: "GitHub", login: { uris: [{ uri: "https://github.com" }] } }],
			}),
		);
		fakeFiles(
			new Map([
				["/in/bw.json", bw],
				[proton, readFileSync(`${FIXTURES}/protonpass-vaults.zip`)],
			]),
		);
		const { run } = setup(scriptedUi(), { password: PW });
		await expect(run("vault.create", { importFile: "/in/bw.json" })).rejects.toThrow(
			"`bramble vault create --import <file> --from <app>`",
		);
		const made = await run("vault.create", {
			importFile: "/in/bw.json",
			from: "bitwarden",
			name: "Moved",
		});
		expect(made).toMatchObject({ vault: { name: "Moved" }, vaults: [{ imported: 1 }] });
		await expect(
			run("vault.create", { importFile: proton, from: "protonpass", name: "One" }),
		).rejects.toThrow(
			"This export has 4 vaults, each named as it is in the export: leave out --name.",
		);
		await expect(
			run("vault.create", { importFile: "/in/backup.bramble", from: "bramble" }),
		).rejects.toThrow("bramble vault create --backup-file /in/backup.bramble");
	});
});

describe("pair --invite", () => {
	/** A sync host whose invite gives a short and a full code, with these events before and after;
	 * `ended` counts the invites that dropped what they left listening. */
	function fakeSync(before: SyncEvent[], after: SyncEvent[]): CliSync & { ended: number } {
		const bus = createSyncBus();
		const sync = {
			ended: 0,
			bus,
			blockedBy: async () => null,
			endInvite: () => {
				sync.ended++;
			},
			enrollment: { stopEnrollInvite: async () => {}, approveEnrollment: async () => {} },
			enrollmentFor: () => ({
				inviteDevice: async () => {
					for (const e of before) bus.emit(e);
					setTimeout(() => {
						for (const e of after) bus.emit(e);
					});
					return { code: "THE-FULL-CODE", shortCode: "1234-5678-9012-3456" };
				},
			}),
		};
		return sync as unknown as CliSync & { ended: number };
	}

	async function invite(sync: CliSync) {
		const ui = scriptedUi(["y"]);
		const { run } = setup(ui, { password: PW });
		await run("vault.create", { name: "Work" });
		return { said: ui.said, result: run("pair", { invite: true }, { sync }) };
	}

	it("shows the short code alone, then the symbols and their digits to compare", async () => {
		const { said, result } = await invite(
			fakeSync(
				[],
				[
					{
						kind: "enroll-approval",
						sas: "4821 0937 5562",
						sasEmoji: [0, 1, 2, 3, 4, 5, 6],
						label: "Phone",
					},
					{ kind: "enrolled", entryJson: "{}" },
				],
			),
		);
		expect((await result).added).toBe("Phone");
		expect(said.join("\n")).toContain("1234-5678-9012-3456");
		expect(said.join("\n")).not.toContain("THE-FULL-CODE");
		expect(said.join("\n")).toContain(
			"🐶 Dog   🐱 Cat   🦁 Lion   🐎 Horse   🦄 Unicorn   🐷 Pig   🐘 Elephant\n  Or the digits: 4821 0937 5562",
		);
	});

	it("shows the full code when the relay couldn't open the short code's room", async () => {
		const { said, result } = await invite(
			fakeSync([{ kind: "short-code-ended" }], [{ kind: "enrolled", entryJson: "{}" }]),
		);
		await result;
		expect(said.join("\n")).toContain("couldn't take a short code");
		expect(said.join("\n")).toContain("THE-FULL-CODE");
		expect(said.join("\n")).not.toContain("1234-5678-9012-3456");
	});

	it("shows a joining device's own name on one line, with nothing in it that could draw over the symbols", async () => {
		const { said, result } = await invite(
			fakeSync(
				[],
				[
					{
						kind: "enroll-approval",
						sas: "4821 0937 5562",
						sasEmoji: [0, 1, 2, 3, 4, 5, 6],
						// Up two lines, wipe them, and draw symbols of its own.
						label: "Phone\u001b[2A\u001b[2K\n  🐶 Dog\u202e",
					},
					{ kind: "enrolled", entryJson: "{}" },
				],
			),
		);
		expect((await result).added).toBe("Phone [2A [2K 🐶 Dog");
		const text = said.join("\n");
		expect(drawsOnTerminal(text)).toBe(false);
		expect(text).toContain("Phone [2A [2K 🐶 Dog is asking to join. It shows:");
	});

	it("ends once too many wrong codes were tried", async () => {
		const sync = fakeSync(
			[],
			[
				{ kind: "short-code-wrong-try", triesLeft: 1 },
				{ kind: "short-code-wrong-try", triesLeft: 0 },
				{ kind: "short-code-withdrawn" },
			],
		);
		const { said, result } = await invite(sync);
		await expect(result).rejects.toThrow(/Too many wrong codes/);
		expect(said.filter((l) => l.startsWith("A wrong code"))).toEqual([
			"A wrong code was tried; 1 try left.",
		]);
		// Nothing it left listening adds a device that joins another vault later.
		expect(sync.ended).toBe(1);
	});
});

describe("generate", () => {
	it("makes passwords and passphrases within the generator's bounds, with no vault", async () => {
		const { run } = setup();
		expect((await run("generate", { length: 32, symbols: false })).password as string).toMatch(
			/^[A-Za-z0-9]{32}$/,
		);
		expect(((await run("generate", { words: 4 })).password as string).split("-")).toHaveLength(4);
		expect(
			((await run("generate", { length: 3 })).password as string).length,
		).toBeGreaterThanOrEqual(8);
	});
});

describe("the interactive mode", () => {
	async function withEntries(ui: Ui) {
		const s = setup(ui, { password: PW });
		await s.run("vault.create", { name: "V" }, { ui: scriptedUi() });
		const quiet = { ui: scriptedUi() };
		await s.run("add", { type: "login", name: "GitHub", username: "me", password: "gh-pw" }, quiet);
		await s.run(
			"add",
			{ type: "login", name: "Bank", password: "x", totp: "JBSWY3DPEHPK3PXP" },
			quiet,
		);
		await s.run("add", { type: "note", name: "Server A", notes: "a" }, quiet);
		await s.run("add", { type: "note", name: "Server B", notes: "b" }, quiet);
		return s;
	}

	it("picks an entry left out, then shows the line to type next time", async () => {
		const ui = scriptedUi(["GitHub"]);
		const { run } = await withEntries(ui);
		expect(await run("get", {})).toMatchObject({ entry: { name: "GitHub" } });
		expect(ui.asked).toEqual(["Select an entry"]);
		expect(ui.said).toEqual(["Tip: run this directly with `bramble get GitHub`"]);
	});

	it("picks among the entries an ambiguous name matched, quoting the tip for a shell", async () => {
		const ui = scriptedUi(["Server B"]);
		const { run } = await withEntries(ui);
		expect(await run("get", { entry: "serv", field: "notes" })).toMatchObject({ value: "b" });
		expect(ui.said).toEqual(["Tip: run this directly with `bramble get 'Server B' --notes`"]);
	});

	it("offers only the logins with a 2FA code for totp", async () => {
		const ui = scriptedUi(["GitHub"]);
		const { run } = await withEntries(ui);
		await expect(run("totp", {})).rejects.toThrow(/no choice "GitHub" among Bank/);
	});

	it("never picks without a terminal, or with --json, and says what to pass", async () => {
		const { run } = await withEntries(scriptedUi());
		await expect(run("get", {})).rejects.toThrow("Name an entry: `bramble get <entry>`.");
		const json = scriptedUi(["GitHub"], { pickers: false });
		await expect(run("get", {}, { ui: json })).rejects.toThrow(/Name an entry/);
		await expect(run("get", { entry: "serv" }, { ui: json })).rejects.toThrow(
			/More than one entry/,
		);
		await expect(run("search", {})).rejects.toThrow("`bramble search <text>`");
		await expect(run("add", { type: "login" })).rejects.toThrow(
			"Name the entry: `bramble add <login|note> <name>`.",
		);
		await expect(run("edit", { entry: "GitHub" }, { ui: json })).rejects.toThrow(
			"Name a change: `bramble edit <entry> --set field=value`.",
		);
	});

	it("names the vault over ls and search for a person at the terminal, and in the JSON", async () => {
		const ui = scriptedUi(["unused"]);
		const { run } = await withEntries(ui);
		expect(await run("list", {})).toMatchObject({ vault: { name: "V", number: 1 } });
		await run("search", { query: "server" });
		await run("search", { query: "nothing like it" });
		expect(ui.said).toEqual(["V: 4 entries", "V: 2 matches"]);
		const json = scriptedUi(["unused"], { pickers: false });
		await run("list", {}, { ui: json });
		await run("list", {}, { ui: scriptedUi() });
		expect(json.said).toEqual([]);
		const empty = setup(scriptedUi(), { password: PW });
		await empty.run("vault.create", { name: "Empty" });
		expect((await runCommand("list", {}, empty.ctx())).text).toBe("No entries in Empty.");
	});

	it("asks what to search for", async () => {
		const ui = scriptedUi(["git"]);
		const { run } = await withEntries(ui);
		expect(await run("search", {})).toMatchObject({ entries: [{ name: "GitHub" }] });
		expect(ui.asked).toEqual(["Search for:"]);
	});

	it("asks for a new entry's type, name and fields, then shows the line without the password", async () => {
		const ui = scriptedUi(["Login", "Mail", "me@example.com", "mail.example.com", ""]);
		const { run } = await withEntries(ui);
		const added = (await run("add", {})).entry as { fields: { password: string } };
		expect(added).toMatchObject({
			name: "Mail",
			urls: ["mail.example.com"],
			fields: { username: "me@example.com" },
		});
		expect(added.fields.password.length).toBeGreaterThanOrEqual(16);
		expect(ui.asked).toEqual([
			"Select a type",
			"Name:",
			"Username (optional):",
			"Website (optional):",
			"Password (leave empty to generate one):",
		]);
		expect(ui.said).toEqual([
			"Tip: run this directly with `bramble add login Mail -u me@example.com --url mail.example.com --generate`",
		]);

		const note = scriptedUi(["Wifi", "the code is 1234"]);
		const made = (await run("add", { type: "note" }, { ui: note })).entry;
		expect(made).toMatchObject({ name: "Wifi", fields: { notes: "the code is 1234" } });
		expect(note.said).toEqual([
			"Tip: run this directly with `bramble add note Wifi --notes <text>`",
		]);
	});

	it("asks which field to change and its value, keeping a secret out of the tip", async () => {
		const ui = scriptedUi(["GitHub", "username", "new-me"]);
		const { run } = await withEntries(ui);
		expect(await run("edit", {})).toMatchObject({ changed: ["username"] });
		expect(ui.asked).toEqual(["Select an entry", "Select a field", "New username:"]);
		expect(ui.said).toEqual([
			"Tip: run this directly with `bramble edit GitHub --set username=new-me`",
		]);

		const pw = scriptedUi(["password", ""]);
		await run("edit", { entry: "GitHub" }, { ui: pw });
		expect(pw.said).toEqual([
			"Tip: run this directly with `bramble edit GitHub --set password=<value>`",
		]);
		const now = await run("get", { entry: "GitHub", field: "password" }, { ui: scriptedUi() });
		expect(now.value).not.toBe("gh-pw");
		expect((now.value as string).length).toBeGreaterThanOrEqual(16);

		const custom = scriptedUi(["New custom field", "pin", "4321"]);
		await run("edit", { entry: "Bank" }, { ui: custom });
		expect(await run("get", { entry: "Bank", field: "pin" }, { ui: scriptedUi() })).toMatchObject({
			value: "4321",
		});
	});

	it("picks a vault for unlock when several have none selected, and for vault rm", async () => {
		const ui = scriptedUi(["2  Beta", "1  Alpha", "Alpha"]);
		const { run, storage } = setup(ui, { password: PW });
		const quiet = { ui: scriptedUi() };
		await run("vault.create", { name: "Alpha" }, quiet);
		await run("vault.create", { name: "Beta" }, quiet);
		await run("lock", {}, quiet);
		await storage.removeMeta(SELECTED_VAULT_KEY);
		expect(await run("unlock", {})).toMatchObject({ vault: { name: "Beta" } });
		await run("vault.remove", {});
		expect(ui.asked).toEqual([
			"Select a vault",
			"Select a vault",
			"Type the vault's name to confirm (Alpha):",
		]);
		expect(ui.said).toContain("Tip: run this directly with `bramble unlock Beta`");
		expect(await run("vault.list", {}, quiet)).toMatchObject({ vaults: [{ name: "Beta" }] });
	});
});

describe("mailbox", () => {
	const NUMBER = "1234 5678 9012 3456 7890 12345";

	/** A sync host for a vault in a group, whose mailbox rounds record `status`. */
	function groupSync(opts: { inGroup?: boolean; status?: MailboxStatusRecord["status"] } = {}) {
		const rounds: string[] = [];
		let storage: StorageAdapter | null = null;
		const sync = {
			blockedBy: async () => null,
			roster: {
				storedGroup: async () =>
					opts.inGroup === false
						? undefined
						: { groupKey: "k", roster: { devices: [], revoked: [] } },
			},
			mailboxRound: async (vaultId: string) => {
				rounds.push(vaultId);
				const status = opts.status ?? "synced";
				await storage?.setMeta(mailboxStatusKey(vaultId), { status, at: 1_700_000_000_000 });
				return status;
			},
		} as unknown as CliSync;
		return { sync, rounds, wire: (s: StorageAdapter) => (storage = s) };
	}

	async function opened(ui: Ui = scriptedUi(), opts: Parameters<typeof groupSync>[0] = {}) {
		const fake = groupSync(opts);
		const env = setup(ui, { password: PW, sync: fake.sync });
		fake.wire(env.storage);
		await env.run("vault.create", { name: "Work" });
		return { ...env, ...fake };
	}

	const setting = (session: VaultSession, key: string) => session.settings()?.[key]?.value;

	it("takes a piped account number: Bramble's mailbox, for every device, and a first round", async () => {
		const { run, session, rounds, ctx } = await opened();
		const result = await runCommand("mailbox.account", { number: NUMBER }, ctx());
		expect(setting(session, MAILBOX_ACCOUNT_PREF_KEY)).toBe(parseAccountNumber(NUMBER));
		expect(setting(session, MAILBOX_PREF_KEY)).toEqual({ kind: "hosted" });
		expect(rounds).toHaveLength(1);
		expect(result.text).toContain("Work syncs through the mailbox hosted by Bramble.");
		expect(result.text).toContain("Synced");
		expect(await run("mailbox")).toMatchObject({
			mailbox: { kind: "hosted" },
			hasAccount: true,
			thisDevice: true,
			status: "synced",
		});
	});

	it("asks for the number unseen at a terminal, and says how to pipe it without one", async () => {
		const ui = scriptedUi([NUMBER]);
		const { run, session } = await opened(ui);
		await run("mailbox.account", {});
		expect(ui.asked).toEqual(["Account number:"]);
		expect(setting(session, MAILBOX_ACCOUNT_PREF_KEY)).toBe(parseAccountNumber(NUMBER));

		const quiet = await opened();
		await expect(quiet.run("mailbox.account", {})).rejects.toThrow(/Pipe the account number in/);
	});

	it("refuses a number that isn't 25 digits, and changes nothing", async () => {
		const { run, session } = await opened();
		await expect(run("mailbox.account", { number: "1234" })).rejects.toThrow(
			"An account number is 25 digits",
		);
		expect(setting(session, MAILBOX_PREF_KEY)).toBeUndefined();
	});

	it("has nothing to set up for a vault that syncs with no device", async () => {
		const { run } = await opened(scriptedUi(), { inGroup: false });
		await expect(run("mailbox.account", { number: NUMBER })).rejects.toThrow(
			"doesn't sync with any device yet",
		);
		await expect(run("mailbox")).rejects.toThrow("doesn't sync with any device yet");
	});

	it("shows the account's figures only when they were read for the number the vault has", async () => {
		const { run, storage, session, ctx } = await opened();
		await run("mailbox.account", { number: NUMBER });
		const vaultId = session.open?.id as string;
		const figures = {
			paidThrough: Date.UTC(2099, 0, 31),
			frozen: false,
			usedBytes: 12_000_000,
			quotaBytes: 1_000_000_000,
			renewal: null,
			at: 1,
		};
		const record = (key: string) => ({ status: "synced", at: 1, account: { ...figures, key } });
		await storage.setMeta(mailboxStatusKey(vaultId), record("another number's"));
		expect((await run("mailbox")).account).toBeNull();
		await storage.setMeta(
			mailboxStatusKey(vaultId),
			record(await accountKeyOf(parseAccountNumber(NUMBER) as string)),
		);
		const shown = await runCommand("mailbox", {}, ctx());
		expect(shown.data.account).toMatchObject({ paidThrough: figures.paidThrough });
		expect(shown.text).toMatch(/Account +Active until 2099-01-31 · 12 MB of 1 GB used/);
		expect(shown.text).toMatch(/This device +On/);
	});

	it("turns off on this device only, and back on", async () => {
		const { run, storage, session, ctx } = await opened();
		await run("mailbox.account", { number: NUMBER });
		const offKey = syncKeyFor(MAILBOX_OFF_PREF_KEY, session.open?.id as string);
		const off = await runCommand("mailbox.off", {}, ctx());
		expect(await storage.getMeta(offKey)).toBe(true);
		expect(off.text).toContain("Your other devices keep using it.");
		expect(setting(session, MAILBOX_PREF_KEY)).toEqual({ kind: "hosted" });
		expect(await run("mailbox")).toMatchObject({ thisDevice: false });
		await run("mailbox.on");
		expect(await storage.getMeta(offKey)).toBe(false);
	});

	it("turns on a vault's mailbox here as the apps' Turn it on here does: Bramble's", async () => {
		const { run, session } = await opened();
		await run("mailbox.on");
		expect(setting(session, MAILBOX_PREF_KEY)).toEqual({ kind: "hosted" });
	});

	it("takes a server of one's own, its token piped or typed, and refuses what isn't one", async () => {
		const { run, session } = await opened();
		await expect(run("mailbox.server", { url: "https://mail.example.com/inbox" })).rejects.toThrow(
			"Enter just the server's address",
		);
		await expect(
			run("mailbox.server", { url: "https://mail.example.com", token: "short" }),
		).rejects.toThrow("A token is at least 16");
		await run("mailbox.server", { url: "https://mail.example.com/", token: "t".repeat(16) });
		expect(setting(session, MAILBOX_PREF_KEY)).toEqual({
			kind: "custom",
			url: "https://mail.example.com",
			token: "t".repeat(16),
		});

		const ui = scriptedUi([""]);
		const typed = await opened(ui);
		await typed.run("mailbox.server", { url: "http://192.168.1.5:8787" });
		expect(ui.asked).toEqual(["Access token, if your server uses one (Enter for none):"]);
		expect(setting(typed.session, MAILBOX_PREF_KEY)).toEqual({
			kind: "custom",
			url: "http://192.168.1.5:8787",
		});
	});

	it("asks for the server's address when it's left out, and names it without a terminal", async () => {
		const ui = scriptedUi(["https://mail.example.com", ""]);
		const { run, session } = await opened(ui);
		await run("mailbox.server", {});
		expect(ui.asked).toEqual([
			"Server address:",
			"Access token, if your server uses one (Enter for none):",
		]);
		expect(setting(session, MAILBOX_PREF_KEY)).toEqual({
			kind: "custom",
			url: "https://mail.example.com",
		});
		const quiet = await opened();
		await expect(quiet.run("mailbox.server", { url: null, token: null })).rejects.toThrow(
			"Name the server: `bramble mailbox server URL`.",
		);
	});

	it("stops on every device once confirmed, by a terminal or by --yes", async () => {
		const ui = scriptedUi(["n"]);
		const { run, session } = await opened(ui);
		await run("mailbox.account", { number: NUMBER });
		expect(await run("mailbox.stop")).toMatchObject({ stopped: false });
		expect(setting(session, MAILBOX_PREF_KEY)).toEqual({ kind: "hosted" });
		expect(await run("mailbox.stop", { yes: true })).toMatchObject({ stopped: true });
		expect(setting(session, MAILBOX_PREF_KEY)).toBeNull();
		// The number stays, as the apps keep it, for turning it on again.
		expect(setting(session, MAILBOX_ACCOUNT_PREF_KEY)).toBe(parseAccountNumber(NUMBER));
		expect(await run("mailbox")).toMatchObject({ mailbox: null });
	});
});

describe("sync in the desktop app's folder", () => {
	const blockedSync = (why: "update-desktop" | "desktop-syncing") =>
		({
			blockedBy: async () => why,
			roster: {
				storedGroup: async () => ({ groupKey: "k", roster: { devices: [], revoked: [] } }),
			},
			keys: { publicKey: async () => null },
		}) as unknown as CliSync;

	it("lists each device by a name cleaned of what could draw over the other rows", async () => {
		const sync = {
			blockedBy: async () => null,
			roster: {
				storedGroup: async () => ({
					groupKey: "k",
					roster: {
						devices: [
							{ id: "a", label: "Laptop", publicKey: "mine", addedAt: 1_700_000_000_000 },
							{
								id: "b",
								label: "\u001b[1A\u001b[2K* Laptop\rhidden",
								publicKey: "theirs",
								addedAt: 1_700_000_000_000,
							},
						],
						revoked: [],
					},
				}),
			},
			keys: { publicKey: async () => "mine" },
		} as unknown as CliSync;
		const { ctx, run } = setup(scriptedUi(), { password: PW, sync });
		await run("vault.create", { name: "Work" });
		const listed = await runCommand("devices", {}, ctx());
		expect(drawsOnTerminal(listed.text)).toBe(false);
		expect(listed.text.split("\n")).toHaveLength(2);
		expect(listed.text).toContain("[1A [2K* Laptop hidden");
	});

	it("leaves sync to a desktop app too old to share it, reading none of its keys", async () => {
		const { run } = setup(scriptedUi(), { password: PW, sync: blockedSync("update-desktop") });
		await run("vault.create", { name: "Work" });
		for (const [command, args] of [
			["sync", {}],
			["sync", { now: true }],
			["devices", {}],
			["pair", { invite: true }],
		] as const) {
			await expect(run(command, args)).rejects.toThrow("Update it to sync them from here too.");
		}
	});

	it("says the desktop app is syncing, and waits for it to lock before syncing from here", async () => {
		const { run, ctx } = setup(scriptedUi(), {
			password: PW,
			sync: blockedSync("desktop-syncing"),
		});
		await run("vault.create", { name: "Work" });
		const shown = await runCommand("sync", {}, ctx());
		expect(shown.data).toMatchObject({ desktopSyncs: true });
		expect(shown.text).toContain("Lock it there to sync from here.");
		await expect(run("sync", { now: true })).rejects.toThrow("Lock it there to sync from here.");
		await expect(run("pair", { invite: true })).rejects.toThrow("Lock it there");
	});
});

// Vaults that take the master password and a key file, or only their emergency code
// (clients/extension/src/fixtures/two-factor/README.md).
describe("a vault with a second factor", () => {
	const FIXTURES = `${process.cwd()}/../extension/src/fixtures/two-factor`;
	const made = JSON.parse(readFileSync(`${FIXTURES}/vault.json`, "utf8")) as {
		password: string;
		emergencyCode: string;
		login: { name: string };
		keyFile: string;
	};
	const FILES: Record<string, Uint8Array> = {
		"/my.key": new TextEncoder().encode(made.keyFile),
		"/film.mov": new Uint8Array(5000),
	};
	for (const name of ["on", "backup", "backup-code-only", "newer"]) {
		FILES[`/${name}.bramble`] = new Uint8Array(readFileSync(`${FIXTURES}/${name}.bramble`));
	}
	/** `on.bramble` with only the slots `keep` keeps. */
	const slimmed = (keep: (slot: Slot) => boolean) => {
		const blob = decodeVaultBlob(FILES["/on.bramble"]!);
		return encodeVaultBlob({ ...blob, slots: blob.slots.filter(keep) });
	};
	FILES["/no-key-file.bramble"] = slimmed(
		(s) => !("payload" in s) || parseTwoFactorSlot(s.payload)?.factor.kind !== "key-file",
	);
	FILES["/no-code.bramble"] = slimmed((s) => s.kind !== SLOT_KIND_RECOVERY);
	const reads: string[] = [];
	beforeEach(() => {
		reads.length = 0;
		setHost({
			invoke: async (command: string, argsJson: string) => {
				const args = JSON.parse(argsJson) as { path: string; offset: number; length: number };
				const file = FILES[args.path];
				if (!file) throw new Error("not granted");
				if (command === "fs_stat") return JSON.stringify({ size: file.length });
				reads.push(args.path);
				return file.subarray(args.offset, args.offset + args.length);
			},
		} as unknown as Host);
	});
	afterEach(() => setHost(undefined));

	const HALVES = { password: made.password, keyFile: "/my.key" };
	const theLogin = { entries: [{ name: made.login.name }] };

	async function locked(name = "on") {
		const s = setup();
		await s.run("vault.create", { name: "Mine" }, { password: "x" });
		const [vaultId] = [...s.storage.vaults.keys()];
		await s.storage.writeVaultBlob(FILES[`/${name}.bramble`]!, vaultId);
		await s.run("lock");
		return s;
	}

	it("unlocks with both halves, by `unlock` or by any command", async () => {
		const { run } = await locked();
		await run("unlock", {}, HALVES);
		expect(await run("list")).toMatchObject(theLogin);
		await run("lock");
		expect(await run("list", {}, HALVES)).toMatchObject(theLogin);
		await run("lock");
		await expect(run("list", {}, { ...HALVES, password: "wrong" })).rejects.toBeInstanceOf(
			WrongPasswordError,
		);
	});

	it("says it needs the key file before it asks for the password", async () => {
		const { run } = await locked();
		for (const command of ["unlock", "list"]) {
			const ui = scriptedUi(["never typed"]);
			await expect(run(command, {}, { ui })).rejects.toThrow(/bramble unlock --key-file <file>/);
			expect(ui.asked).toEqual([]);
		}
	});

	it("says when the file isn't a key file, and never reads one too long to be", async () => {
		const { run } = await locked();
		const wrong = { password: made.password, keyFile: "/film.mov" };
		await expect(run("unlock", {}, wrong)).rejects.toThrow("That isn't a Bramble key file.");
		expect(reads).toEqual([]);
	});

	it("unlocks with the emergency code, piped in or asked for", async () => {
		const { run } = await locked("newer");
		await expect(run("unlock", {}, HALVES)).rejects.toThrow(/bramble unlock --emergency-code/);
		await run("unlock", { emergencyCode: made.emergencyCode });
		expect(await run("list")).toMatchObject(theLogin);
		await run("lock");
		const ui = scriptedUi([made.emergencyCode.toLowerCase()]);
		await run("unlock", { emergencyCode: true }, { ui });
		expect(ui.asked).toEqual(["Emergency code:"]);
		await run("lock");
		await expect(run("unlock", { emergencyCode: "ABCDE" })).rejects.toThrow(
			"Incorrect emergency code",
		);
	});

	it("points to the emergency code where the second factor needs an app", async () => {
		const { run } = await locked("no-key-file");
		await expect(run("unlock", {}, HALVES)).rejects.toThrow(/`bramble unlock --emergency-code`/);
		const create = { name: "Back", backupFile: "/no-key-file.bramble" };
		await expect(run("vault.create", create, HALVES)).rejects.toThrow(/pass --emergency-code/);
		await run("unlock", { emergencyCode: made.emergencyCode });
		expect(await run("list")).toMatchObject(theLogin);
	});

	it("says when there is no emergency code, before asking for one", async () => {
		const { run } = await locked("no-code");
		const ui = scriptedUi(["never typed"]);
		const code = { emergencyCode: true };
		await expect(run("unlock", code, { ui })).rejects.toThrow("This vault has no emergency code.");
		const create = { name: "Back", backupFile: "/no-code.bramble", ...code };
		await expect(run("vault.create", create, { ui })).rejects.toThrow(
			"This backup has no emergency code.",
		);
		expect(ui.asked).toEqual([]);
	});

	it("takes an empty line piped in for a wrong code, not for none", async () => {
		const { run } = await locked();
		const nothing = { emergencyCode: "" };
		await expect(run("unlock", nothing, HALVES)).rejects.toThrow("Incorrect emergency code");
		const create = { name: "Back", backupFile: "/backup.bramble", ...nothing };
		await expect(run("vault.create", create, HALVES)).rejects.toThrow("Incorrect emergency code");
	});

	it("makes a vault from a backup with both halves, or with its emergency code", async () => {
		for (const [file, args, more] of [
			["/backup.bramble", {}, HALVES],
			["/backup.bramble", { emergencyCode: made.emergencyCode }, {}],
			["/backup-code-only.bramble", { emergencyCode: made.emergencyCode }, {}],
		] as const) {
			const { run } = setup();
			await run("vault.create", { name: "Back", backupFile: file, ...args }, more);
			expect(await run("list")).toMatchObject(theLogin);
		}
		const { run, storage } = setup();
		const create = (backupFile: string, more = {}) =>
			run("vault.create", { name: "Back", backupFile }, { password: made.password, ...more });
		await expect(create("/backup.bramble")).rejects.toThrow(/pass --key-file <file>/);
		await expect(create("/backup-code-only.bramble")).rejects.toThrow(/pass --emergency-code/);
		expect(storage.vaults.size).toBe(0);
	});

	it("imports a backup into the open vault the same ways", async () => {
		const { run } = setup();
		await run("vault.create", { name: "Mine" }, { password: "x" });
		const backup = { file: "/backup.bramble", filePassword: made.password };
		await expect(run("import", backup)).rejects.toThrow(/pass --key-file <file>/);
		// The key file named for the import is the backup's; the vault's own isn't tried on it.
		await expect(run("import", backup, { keyFile: "/my.key" })).rejects.toThrow(/--key-file/);
		await run("import", { ...backup, keyFile: "/my.key" });
		expect(await run("list")).toMatchObject(theLogin);
		await expect(
			run("import", { file: "/backup.bramble", emergencyCode: "ABCDE" }),
		).rejects.toThrow("Incorrect emergency code");
	});

	it("exports to KeePass only once the master password is checked again", async () => {
		const { run } = await locked();
		await run("unlock", {}, HALVES);
		await expect(
			run(
				"export",
				{ file: "/out.kdbx", format: "kdbx", filePassword: "f" },
				{ password: "wrong" },
			),
		).rejects.toBeInstanceOf(WrongPasswordError);
	});
});
