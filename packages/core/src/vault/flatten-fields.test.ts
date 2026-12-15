import { describe, expect, it } from "vitest";
import type { EntryData } from "../hooks/useVault";
import { flattenUnknownFields } from "./flatten-fields";

const identity = {
	type: "identity",
	name: "P",
	notes: "n",
	tags: ["home"],
	icon: { source: "builtin", key: "github.com" },
	customFields: [{ key: "k", value: "v" }],
	createdAt: 1,
	updatedAt: 2,
	archivedAt: 3,
	partStamps: {},
	partStampsAt: { wall: 1, counter: 0, node: "a" },
	person: { first: "A", last: "B" },
	email: "a@b",
} as unknown as EntryData;

describe("flattenUnknownFields", () => {
	it("lists a newer type's own fields, nested ones one level deep", () => {
		expect(flattenUnknownFields(identity)).toEqual([
			{ key: "person.first", value: "A" },
			{ key: "person.last", value: "B" },
			{ key: "email", value: "a@b" },
		]);
	});

	it("joins a list of strings with newlines and writes anything else as JSON", () => {
		const e = { type: "x", name: "n", lines: ["a", "b"], count: 3, deep: { a: { b: 1 } } };
		expect(flattenUnknownFields(e as unknown as EntryData)).toEqual([
			{ key: "lines", value: "a\nb" },
			{ key: "count", value: "3" },
			{ key: "deep.a", value: '{"b":1}' },
		]);
	});

	it("leaves out empty values", () => {
		const e = { type: "x", name: "n", blank: "", none: null, empty: {} };
		expect(flattenUnknownFields(e as unknown as EntryData)).toEqual([]);
	});
});
