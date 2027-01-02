import { describe, expect, it } from "vitest";
import type { PendingNewLogin } from "../adapters/shell";
import type { Entry, LoginEntry } from "../hooks/useVault";
import { planPendingLogins } from "./pending-login";

function login(id: string, overrides: Partial<LoginEntry> = {}): LoginEntry {
	return {
		id,
		type: "login",
		name: `entry-${id}`,
		urls: [],
		username: "me@example.com",
		password: "pw",
		...overrides,
	} as LoginEntry;
}

function pending(key: string, overrides: Partial<PendingNewLogin> = {}): PendingNewLogin {
	return {
		key,
		name: "example.com",
		url: "https://example.com",
		username: "me@example.com",
		password: `generated-${key}`,
		...overrides,
	};
}

describe("planPendingLogins", () => {
	it("turns a login made in the picker into a new login entry", () => {
		const out = planPendingLogins([], [pending("a")]);
		expect(out.done).toEqual([]);
		expect(out.add).toEqual([
			{
				key: "a",
				data: {
					type: "login",
					name: "example.com",
					urls: ["https://example.com"],
					username: "me@example.com",
					password: "generated-a",
				},
			},
		]);
	});

	it("keeps an app's androidapp:// identity as the login's url", () => {
		const out = planPendingLogins(
			[],
			[pending("a", { name: "Spotify", url: "androidapp://com.spotify.music" })],
		);
		expect(out.add[0]!.data.urls).toEqual(["androidapp://com.spotify.music"]);
		expect(out.add[0]!.data.name).toBe("Spotify");
	});

	it("keeps the website that vouches for the app beside the app", () => {
		const out = planPendingLogins(
			[],
			[
				pending("a", {
					name: "Collie",
					url: "androidapp://im.collie.app",
					website: "https://collie.im",
				}),
			],
		);
		expect(out.add[0]!.data.urls).toEqual(["https://collie.im", "androidapp://im.collie.app"]);
	});

	it("still adds an app's login when only its website has the same one", () => {
		const entries: Entry[] = [
			login("e1", { urls: ["https://collie.im/login"], password: "generated-a" }),
		];
		const app = { url: "androidapp://im.collie.app", website: "https://collie.im" };
		expect(planPendingLogins(entries, [pending("a", app)]).add).toHaveLength(1);
	});

	it.each([
		["android://AAbb==@im.collie.app", "androidapp://im.collie.app"],
		["androidapp://im.collie.app", "android://AAbb==@im.collie.app/"],
	])("adds nothing when the app's login is saved, however the app is written", (url, saved) => {
		const entries: Entry[] = [login("e1", { urls: [saved], password: "generated-a" })];
		expect(planPendingLogins(entries, [pending("a", { url })])).toEqual({
			add: [],
			update: [],
			done: ["a"],
		});
		const other = pending("a", { url: "android://AAbb==@im.collie.other" });
		expect(planPendingLogins(entries, [other]).add).toHaveLength(1);
	});

	it("never drops a record's website for a later one without it", () => {
		const url = "androidapp://im.collie.app";
		const out = planPendingLogins(
			[],
			[
				pending("a", { url, website: "https://collie.im" }),
				pending("b", { url, password: "generated-a" }),
			],
		);
		expect(out.add.map((a) => a.data.urls)).toEqual([["https://collie.im", url]]);
		expect(out.done).toEqual(["b"]);
	});

	it("saves a login with no site, named after its username", () => {
		const out = planPendingLogins([], [pending("a", { name: "  ", url: "" })]);
		expect(out.add[0]!.data.urls).toEqual([]);
		expect(out.add[0]!.data.name).toBe("me@example.com");
	});

	it("falls back to the site's host when the name is blank", () => {
		const out = planPendingLogins(
			[],
			[pending("a", { name: "", url: "https://www.acme.test/signup" })],
		);
		expect(out.add[0]!.data.name).toBe("www.acme.test");
	});

	// An earlier drain saved it and was stopped before it could remove it from the queue.
	it("marks one already in the vault as done instead of adding it twice", () => {
		const entries: Entry[] = [
			login("e1", { urls: ["https://example.com"], password: "generated-a" }),
		];
		const out = planPendingLogins(entries, [pending("a"), pending("b")]);
		expect(out.done).toEqual(["a"]);
		expect(out.add.map((a) => a.key)).toEqual(["b"]);
	});

	it("still adds one whose password matches a login with another username", () => {
		const entries: Entry[] = [
			login("e1", { username: "someone@else.test", password: "generated-a" }),
		];
		expect(planPendingLogins(entries, [pending("a")]).add.map((a) => a.key)).toEqual(["a"]);
	});

	it("adds the same login queued twice only once", () => {
		const out = planPendingLogins([], [pending("a"), pending("b", { password: "generated-a" })]);
		expect(out.add.map((a) => a.key)).toEqual(["b"]);
		expect(out.done).toEqual(["a"]);
	});

	it("never treats a passwordless login as a duplicate", () => {
		const entries: Entry[] = [login("e1", { password: "" })];
		const out = planPendingLogins(entries, [pending("a", { password: "" })]);
		expect(out.add.map((a) => a.key)).toEqual(["a"]);
	});

	it("does nothing with nothing pending", () => {
		expect(planPendingLogins([login("e1")], [])).toEqual({ add: [], update: [], done: [] });
	});

	describe("a new password for a saved login", () => {
		it("updates the login it names", () => {
			const out = planPendingLogins(
				[login("e1")],
				[pending("a", { entryId: "e1", password: "new" })],
			);
			expect(out.update).toEqual([{ key: "a", entryId: "e1", password: "new" }]);
			expect(out.add).toEqual([]);
		});

		it("is done when the login already has it", () => {
			const out = planPendingLogins(
				[login("e1")],
				[pending("a", { entryId: "e1", password: "pw" })],
			);
			expect(out).toEqual({ add: [], update: [], done: ["a"] });
		});

		it("saves it as a new login when that login is gone", () => {
			const out = planPendingLogins([], [pending("a", { entryId: "e1", password: "new" })]);
			expect(out.add.map((a) => a.data.password)).toEqual(["new"]);
			expect(out.update).toEqual([]);
		});

		it("never updates another kind of entry with that id", () => {
			const card = { id: "e1", type: "card", name: "Visa" } as unknown as Entry;
			const out = planPendingLogins([card], [pending("a", { entryId: "e1", password: "new" })]);
			expect(out.update).toEqual([]);
			expect(out.add).toHaveLength(1);
		});
	});

	it("drops a filled password once its form is sent with the username", () => {
		const out = planPendingLogins(
			[],
			[
				pending("a", { username: "" }),
				pending("b"),
				pending("c", { username: " ME@example.com ", password: "generated-a" }),
			],
		);
		expect(out.done).toEqual(["a"]);
		expect(out.add.map((a) => a.key)).toEqual(["b", "c"]);
	});

	it("turns a filled password into the update that followed it", () => {
		const out = planPendingLogins(
			[login("e1", { password: "old" })],
			[pending("a"), pending("b", { name: "entry-e1", entryId: "e1", password: "generated-a" })],
		);
		expect(out.done).toEqual(["a"]);
		expect(out.update).toEqual([{ key: "b", entryId: "e1", password: "generated-a" }]);
	});

	it("drops a record told again with another case or spacing of its username", () => {
		const out = planPendingLogins(
			[],
			[
				pending("a", { username: "Me@Example.com" }),
				pending("b", { username: " me@example.com ", password: "generated-a" }),
			],
		);
		expect(out.done).toEqual(["a"]);
		expect(out.add.map((a) => a.key)).toEqual(["b"]);
	});

	it("keeps a filled password that another site's record repeats", () => {
		const out = planPendingLogins(
			[],
			[
				pending("a", { username: "" }),
				pending("b", { url: "https://other.net", password: "generated-a" }),
			],
		);
		expect(out.done).toEqual([]);
		expect(out.add.map((a) => a.key)).toEqual(["a", "b"]);
	});

	it("keeps the name typed in New login when the form's save repeats it", () => {
		const out = planPendingLogins(
			[],
			[pending("a", { name: "Work mail" }), pending("b", { password: "generated-a" })],
		);
		expect(out.add.map((a) => [a.key, a.data.name])).toEqual([["a", "Work mail"]]);
		expect(out.done).toEqual(["b"]);
	});

	it("keeps an update that a later new record repeats", () => {
		const out = planPendingLogins(
			[login("e1", { urls: ["https://example.com"], password: "old" })],
			[pending("a", { entryId: "e1", password: "new" }), pending("b", { password: "new" })],
		);
		expect(out.update).toEqual([{ key: "a", entryId: "e1", password: "new" }]);
		expect(out.done).not.toContain("a");
	});

	it("counts a login as saved on the same site, whatever its page, or anywhere for one with no site", () => {
		const entries: Entry[] = [
			login("e1", { urls: ["https://example.com/login"], password: "generated-a" }),
			login("e2", { urls: ["https://elsewhere.test"], password: "generated-b" }),
		];
		const out = planPendingLogins(entries, [pending("a"), pending("b", { url: "" })]);
		expect(out.done).toEqual(["a", "b"]);
		expect(out.add).toEqual([]);
	});

	it("adds the same login queued for two sites to each", () => {
		const out = planPendingLogins(
			[],
			[pending("a"), pending("b", { url: "https://other.net", password: "generated-a" })],
		);
		expect(out.add.map((a) => a.key)).toEqual(["a", "b"]);
	});

	it("keeps every sign-up, whatever came after it", () => {
		const out = planPendingLogins(
			[login("e1", { urls: ["https://example.com"], password: "generated-a" })],
			[
				pending("a", { username: "other@example.com" }),
				pending("b", { username: "third@example.com", password: "generated-a" }),
				pending("c", { url: "https://other.net", password: "generated-a" }),
			],
		);
		expect(out.done).toEqual([]);
		expect(out.add.map((a) => a.key)).toEqual(["a", "b", "c"]);
	});
});
