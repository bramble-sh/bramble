/** @vitest-environment happy-dom */
import { afterEach, describe, expect, it } from "vitest";
import { lastTint, showLastTint, showTint } from "./tint";

afterEach(() => {
	localStorage.clear();
	delete document.documentElement.dataset.tint;
});

describe("the tint last shown", () => {
	it("is kept for a window that opens before any vault has loaded", () => {
		showTint("sky");
		delete document.documentElement.dataset.tint;
		showLastTint();
		expect(document.documentElement.dataset.tint).toBe("sky");
		expect(lastTint()).toBe("sky");
	});

	it("clears a tint left over from another vault when the last had none", () => {
		document.documentElement.dataset.tint = "leaf";
		showTint(undefined);
		document.documentElement.dataset.tint = "leaf";
		showLastTint();
		expect(document.documentElement.dataset.tint).toBeUndefined();
	});

	it("ignores a stored value that isn't a vault colour", () => {
		localStorage.setItem("vault-tint-last", "chartreuse");
		expect(lastTint()).toBeUndefined();
	});
});
