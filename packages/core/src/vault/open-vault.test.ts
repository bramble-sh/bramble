import { describe, expect, it } from "vitest";
import type { EntryData, LoginEntryData } from "../hooks/useVault";
import type { EntriesPayload } from "../sync";
import type { EncryptedEntry } from "../vault-format";
import { emptyVaultEntries } from "./entry-mutations";
import { changeKey, harness, vaultDisk } from "./entry-mutations.harness";

const note = (name: string): EntryData => ({ type: "note", name });
const at = (wall: number, node: string) => ({ wall, counter: 0, node });

/** A version of an entry as `key` sealed it, by its own writer. */
const version = (id: string, name: string, wall: number, node: string, key = "ct") =>
	({
		id,
		wrappedDek: "wd",
		dekIv: "di",
		ciphertext: `${key}:${JSON.stringify(note(name))}`,
		iv: "iv",
		hlc: at(wall, node),
		vv: { [node]: at(wall, node) },
	}) satisfies EncryptedEntry;

/** A vault holding `payload`, and the app that opens it. */
async function vaultWith(payload: EntriesPayload) {
	const disk = vaultDisk();
	const app = harness(undefined, undefined, disk);
	await app.mutations.writeEntriesBlob(payload);
	const names = (es: readonly { name: string }[] = []) => es.map((e) => e.name).sort();
	return {
		disk,
		app,
		/** Runs `change` as the next batch of entries is about to be opened. */
		beforeEntriesOpen(change: () => Promise<void>) {
			const open = app.crypto.decryptEntries;
			app.crypto.decryptEntries = async (ps) => {
				app.crypto.decryptEntries = open;
				await change();
				return open(ps);
			};
		},
		shown: async () => names((await app.open())?.decrypted),
		/** Every version left in the file that opens under the key loaded now. */
		readable: async () => {
			const p = await app.mutations.readEntriesPayload();
			const opened = await app.crypto.decryptEntries([...p.entries, ...(p.conflicts ?? [])]);
			return names(opened.flatMap((json) => (json === null ? [] : [JSON.parse(json)])));
		},
		setAside: () =>
			names(
				app.setAside().map((e) => JSON.parse(e.ciphertext.slice(e.ciphertext.indexOf(":") + 1))),
			),
	};
}

// Rotate secret and Pair again seal the vault again under a new key, which every window of the app
// then has loaded. One reading the file at that moment holds entries the old key sealed.
describe("opening a vault while its key changes", () => {
	it("opens it as it is afterwards, and sets nothing aside", async () => {
		const v = await vaultWith({
			entries: [version("a", "a", 1, "x"), version("b", "b", 2, "x")],
			conflicts: [version("a", "a, elsewhere", 1, "y")],
			tombstones: [],
		});
		v.beforeEntriesOpen(() => changeKey(v.disk));
		expect(await v.shown()).toEqual(["a, elsewhere", "b"]);
		expect(v.setAside()).toEqual([]);
		expect(await v.readable()).toEqual(["a", "a, elsewhere", "b"]);
	});

	it("still sets aside an entry this vault's key doesn't open", async () => {
		const v = await vaultWith({
			entries: [version("a", "a", 1, "x"), version("s", "stray", 1, "z", "other")],
			tombstones: [],
		});
		v.beforeEntriesOpen(() => changeKey(v.disk));
		expect(await v.shown()).toEqual(["a"]);
		expect(v.setAside()).toEqual(["stray"]);
		expect((await v.app.mutations.readEntriesPayload()).entries.map((e) => e.id)).toEqual(["a"]);
	});

	it("never puts a version combined under the old key over the ones sealed again", async () => {
		const disk = vaultDisk();
		const phone = harness(undefined, "phone", disk);
		const laptop = harness(undefined, "laptop", disk);
		const login: LoginEntryData = {
			type: "login",
			name: "Bank",
			urls: [],
			username: "u",
			password: "p",
		};
		const start = await phone.mutations.add(emptyVaultEntries(), login);
		const id = start.entries[0]!.id;
		await phone.mutations.update(start, id, { ...login, username: "from the phone" });
		await laptop.mutations.update(start, id, { ...login, notes: "from the laptop" });
		expect((await phone.mutations.readEntriesPayload()).conflicts).toHaveLength(1);

		// The key changes once the combined version is sealed and tried, before it is written.
		const { encryptEntry, decryptEntries } = phone.crypto;
		phone.crypto.encryptEntry = async (json) => {
			phone.crypto.encryptEntry = encryptEntry;
			phone.crypto.decryptEntries = async (ps) => {
				phone.crypto.decryptEntries = decryptEntries;
				const opened = await decryptEntries(ps);
				await changeKey(disk);
				return opened;
			};
			return encryptEntry(json);
		};
		const opened = await phone.open();
		expect(phone.setAside()).toEqual([]);
		expect(opened?.decrypted.map((e) => e.id)).toEqual([id]);

		// Opened again, they combine under the key that stayed.
		const [combined] = (await phone.open())!.decrypted;
		expect(combined).toMatchObject({ username: "from the phone", notes: "from the laptop" });
	});

	it("gives up when the key never stays the same, having changed nothing", async () => {
		const v = await vaultWith({ entries: [version("a", "a", 1, "x")], tombstones: [] });
		const open = v.app.crypto.decryptEntries;
		let key = 2;
		let changing = false;
		v.app.crypto.decryptEntries = async (ps) => {
			// Not the batch opened again under the write lock, which a key change waits for.
			if (!changing && ps.length === 1) {
				changing = true;
				await changeKey(v.disk, `ct${key++}`);
				changing = false;
			}
			return open(ps);
		};
		await expect(v.app.open()).rejects.toThrow("kept changing");
		v.app.crypto.decryptEntries = open;
		expect(v.setAside()).toEqual([]);
		expect(await v.readable()).toEqual(["a"]);
	});
});

describe("setting aside a version that was kept beside the one shown", () => {
	// Its displayed version was set aside before, so the canonical form shows this one.
	it("takes it out of the file too, and opens the rest", async () => {
		const v = await vaultWith({
			entries: [version("a", "a", 1, "x")],
			conflicts: [version("s", "stray", 1, "z", "other")],
			tombstones: [],
		});
		expect(await v.shown()).toEqual(["a"]);
		expect(v.setAside()).toEqual(["stray"]);
		expect((await v.app.mutations.readEntriesPayload()).conflicts ?? []).toEqual([]);
	});
});
