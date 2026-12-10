import { describe, expect, it, vi } from "vitest";

// Stands in for Chromium's IntersectionObserver v2: the test says what the browser reports.
let report: (isVisible: boolean) => void = () => {
	throw new Error("nothing observed");
};
class FakeIntersectionObserver {
	constructor(cb: (entries: { isVisible: boolean }[]) => void) {
		report = (isVisible) => cb([{ isVisible }]);
	}
	observe(): void {}
	disconnect(): void {}
}
Object.defineProperty(FakeIntersectionObserver.prototype, "trackVisibility", { value: false });
(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeIntersectionObserver;

let clock = 1_000;
vi.spyOn(performance, "now").mockImplementation(() => clock);

const { vouchVisibility } = await import("./visibility-vouch");

describe("vouchVisibility", () => {
	it("vouches only once the browser has seen it visible for a moment", () => {
		const vouch = vouchVisibility({} as Element);
		expect(vouch.visible()).toBe(false);

		report(true);
		expect(vouch.visible()).toBe(true);
		expect(vouch.justVisible()).toBe(true);
		clock += 499;
		expect(vouch.justVisible()).toBe(true);
		clock += 1;
		expect(vouch.justVisible()).toBe(false);

		// A repeat report while still visible keeps the clock.
		report(true);
		expect(vouch.justVisible()).toBe(false);

		// Covered, then uncovered: the moment starts again.
		report(false);
		expect(vouch.visible()).toBe(false);
		expect(vouch.justVisible()).toBe(false);
		clock += 1_000;
		report(true);
		expect(vouch.justVisible()).toBe(true);
		clock += 500;
		expect(vouch.justVisible()).toBe(false);
	});
});
