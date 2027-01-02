import { expect, it } from "vitest";
import { rowsEach } from "./vault-rows";
import cases from "./vault-rows.cases.json";

it.each(cases)("$name", ({ counts, room, shown }) => {
	expect(rowsEach(counts, room)).toEqual(shown);
});
