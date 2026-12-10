import { describe, expect, it } from "vitest";
import { wellFormed, wellFormedJson } from "./well-formed";

describe("wellFormed", () => {
	it("replaces a lone high or low surrogate, wherever it sits", () => {
		expect(wellFormed("a\uD800b")).toBe("a�b");
		expect(wellFormed("\uDC00")).toBe("�");
		expect(wellFormed("end\uDBFF")).toBe("end�");
		expect(wellFormed("\uDC00\uD800")).toBe("��");
	});

	it("keeps a surrogate pair, and text without surrogates, as it is", () => {
		expect(wellFormed("emoji 😀 ok")).toBe("emoji 😀 ok");
		expect(wellFormed("plain")).toBe("plain");
	});
});

describe("wellFormedJson", () => {
	it("writes no lone surrogate escape a strict decoder would refuse, in values or keys", () => {
		const json = wellFormedJson({
			name: "x\uD800",
			list: ["\uDC00"],
			["k\uD800"]: { deep: "\uDBFF" },
		});
		expect(json).not.toMatch(/\\ud[89a-f]/i);
		expect(JSON.parse(json)).toEqual({
			name: "x�",
			list: ["�"],
			["k�"]: { deep: "�" },
		});
	});

	it("is JSON.stringify for anything already well formed", () => {
		const value = { a: 1, b: [true, null, "😀"], c: { d: "e" } };
		expect(wellFormedJson(value)).toBe(JSON.stringify(value));
	});
});
