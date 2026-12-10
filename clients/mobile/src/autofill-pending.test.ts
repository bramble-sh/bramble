import { beforeEach, describe, expect, it, vi } from "vitest";

// Directory.Data as a map of path -> contents, with the Filesystem calls the handoff makes.
const { disk } = vi.hoisted(() => ({ disk: new Map<string, string>() }));
const gone = () => Object.assign(new Error("File does not exist"), { code: "OS-PLUG-FILE-0008" });

vi.mock("@capacitor/filesystem", () => ({
	Directory: { Data: "DATA" },
	Encoding: { UTF8: "utf8" },
	Filesystem: {
		readdir: async ({ path }: { path: string }) => {
			const names = [...disk.keys()]
				.filter((p) => p.startsWith(`${path}/`))
				.map((p) => p.slice(path.length + 1));
			if (names.length === 0) throw gone();
			return { files: names.map((name) => ({ name, type: "file" })) };
		},
		stat: async ({ path }: { path: string }) => {
			if (!disk.has(path)) throw gone();
			return { type: "file" };
		},
		readFile: async ({ path }: { path: string }) => {
			if (!disk.has(path)) throw gone();
			return { data: disk.get(path) };
		},
		deleteFile: vi.fn(async ({ path }: { path: string }) => {
			if (!disk.delete(path)) throw gone();
		}),
	},
}));

const { createPendingSaves, pendingAutofillSaves } = await import("./autofill-pending");

const save = (password: string, host = "example.com") =>
	JSON.stringify({ name: host, url: `https://${host}`, username: "alice", password, at: 1 });

beforeEach(() => disk.clear());

describe("pendingAutofillSaves", () => {
	it("lists nothing when nothing was captured", async () => {
		await expect(pendingAutofillSaves()).resolves.toEqual([]);
	});

	it("lists every capture oldest first, leaving their files until each is taken", async () => {
		disk.set("autofill_pending_saves/1700000000002-b.json", save("second", "b.test"));
		disk.set("autofill_pending_saves/1700000000001-a.json", save("first", "a.test"));
		const all = await pendingAutofillSaves();
		expect(all.map((s) => s.password)).toEqual(["first", "second"]);
		expect(all[0]).toEqual({
			id: "autofill_pending_saves/1700000000001-a.json",
			name: "a.test",
			url: "https://a.test",
			username: "alice",
			password: "first",
		});
		expect(disk.size).toBe(2);
	});

	it("keeps an app's link, and drops a URL of any other kind", async () => {
		const at = (n: number, url: unknown) =>
			disk.set(
				`autofill_pending_saves/${n}.json`,
				JSON.stringify({ name: "Shop", url, username: "alice", password: `pw${n}` }),
			);
		at(1, "androidapp://com.shop.app");
		at(2, "javascript:alert(1)");
		at(3, "http://shop.test");
		at(4, "shop.test");
		at(5, 7);
		at(6, "evil:https://shop.test");
		const all = await pendingAutofillSaves();
		expect(all.map((s) => s.url)).toEqual(["androidapp://com.shop.app", "", "", "", "", ""]);
		expect(all.map((s) => s.name)).toEqual(Array(6).fill("Shop"));
	});

	// A capture an older build left, from before the update.
	it("reads the single capture an older build wrote, ahead of newer ones", async () => {
		disk.set("autofill_pending_saves/1700000000001-a.json", save("new"));
		disk.set(
			"autofill_pending_save.json",
			JSON.stringify({ host: "com.shop.app", username: "alice", password: "old", at: 1 }),
		);
		const all = await pendingAutofillSaves();
		expect(all.map((s) => [s.id, s.password])).toEqual([
			["autofill_pending_save.json", "old"],
			["autofill_pending_saves/1700000000001-a.json", "new"],
		]);
		// Its host might be a site or an app, so it names the entry without guessing a URL.
		expect(all[0]).toMatchObject({ name: "com.shop.app", url: "" });
	});

	it("skips a file still being written, and removes one that holds no capture", async () => {
		disk.set("autofill_pending_saves/1700000000001-a.tmp", save("half"));
		disk.set("autofill_pending_saves/1700000000002-b.json", "{not json");
		disk.set("autofill_pending_saves/1700000000003-c.json", JSON.stringify({ host: "x" }));
		disk.set("autofill_pending_saves/1700000000004-d.json", save(""));
		await expect(pendingAutofillSaves()).resolves.toEqual([]);
		expect([...disk.keys()]).toEqual(["autofill_pending_saves/1700000000001-a.tmp"]);
	});
});

describe("createPendingSaves", () => {
	it("offers each capture in turn, removing its file once it is taken", async () => {
		disk.set("autofill_pending_saves/1-a.json", save("first"));
		disk.set("autofill_pending_saves/2-b.json", save("second"));
		const saves = createPendingSaves();
		const changed = vi.fn();
		saves.subscribe(changed);
		await saves.refresh();
		const first = saves.next();
		expect(first?.password).toBe("first");
		expect(changed).toHaveBeenCalled();

		saves.take(first!);
		expect(saves.next()?.password).toBe("second");
		await vi.waitFor(() => expect(disk.has("autofill_pending_saves/1-a.json")).toBe(false));
		expect(disk.has("autofill_pending_saves/2-b.json")).toBe(true);
	});

	// A look that started before the take must not bring it back.
	it("never offers a taken capture again, even from a look that still lists it", async () => {
		disk.set("autofill_pending_saves/1-a.json", save("first"));
		const list = vi.fn(pendingAutofillSaves);
		const saves = createPendingSaves({ list, remove: async () => {} });
		await saves.refresh();
		saves.take(saves.next()!);
		await saves.refresh();
		expect(saves.next()).toBeUndefined();
	});

	// The app compares by identity, so a fresh look must not make the waiting capture look new.
	it("keeps the same object for a capture still waiting across looks", async () => {
		disk.set("autofill_pending_saves/1-a.json", save("first"));
		const saves = createPendingSaves();
		await saves.refresh();
		const before = saves.next();
		disk.set("autofill_pending_saves/2-b.json", save("second"));
		await saves.refresh();
		expect(saves.next()).toBe(before);
	});

	it("picks up a capture that arrives later", async () => {
		const saves = createPendingSaves();
		await saves.refresh();
		expect(saves.next()).toBeUndefined();
		disk.set("autofill_pending_saves/1-a.json", save("later"));
		await saves.refresh();
		expect(saves.next()?.password).toBe("later");
	});
});
