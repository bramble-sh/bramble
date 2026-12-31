import type { Entry } from "@core/hooks/useVault";
import { describe, expect, it, vi } from "vitest";
import { desktopRow, editableData } from "./desktop-entries";

vi.mock("./vault-session", () => ({}));
vi.mock("./storage", () => ({}));
vi.mock("./crypto", () => ({}));
vi.mock("./autofill", () => ({}));
vi.mock("./slot-marks", () => ({}));

const passkey = {
	credentialId: "id",
	rpId: "example.org",
	userHandle: "user",
	alg: -7,
	publicKeyCose: "public",
	privateKey: "private",
	signCount: 0,
	createdAt: 1,
};
const login: Entry = {
	type: "login",
	id: "first",
	name: "Groceries",
	username: "test",
	password: "example",
	urls: ["https://user:password@example.org/private?token=hidden", "invalid host"],
	tags: ["family"],
	notes: "note details",
	totp: "seed",
	passkeys: [passkey],
	customFields: [{ key: "secret", value: "answer", hidden: true }],
	passwordChangelog: [{ value: "old password", changedAt: 1 }],
};
describe("a desktop entry shared with an approved browser", () => {
	it("exposes only the list fields when searching", () => {
		expect(desktopRow(login)).toEqual([
			{
				id: "first",
				type: "login",
				name: "Groceries",
				secondary: "test",
				hosts: ["example.org"],
				archived: false,
				tags: ["family"],
			},
		]);
		expect(
			desktopRow({ id: "n", name: "List", type: "note", notes: "private note" })[0]?.secondary,
		).toBe("");
	});
	it("keeps passkeys, history and writer metadata out of the editor in both directions", () => {
		const data = editableData({
			...login,
			createdAt: 1,
			updatedAt: 2,
			archivedAt: 3,
			unknown: "anything",
		});
		expect(data).toMatchObject({ name: "Groceries", password: "example", notes: "note details" });
		for (const key of [
			"passkeys",
			"passwordChangelog",
			"id",
			"createdAt",
			"updatedAt",
			"archivedAt",
			"unknown",
		])
			expect(data).not.toHaveProperty(key);
		expect(login.passkeys).toEqual([passkey]);
	});
	it("never lists or edits credentials used to unlock a vault", () => {
		const hidden: Entry = { type: "unlock-key", id: "hidden", name: "key", passkey };
		expect(desktopRow(hidden)).toEqual([]);
		expect(() => editableData(hidden)).toThrow();
		expect(() => editableData({ type: "login", name: "malformed" })).toThrow();
	});
});
