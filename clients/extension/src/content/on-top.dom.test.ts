/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// Chromium's half: the browser itself says whether it can see the menu (IntersectionObserver v2).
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

const raises = vi.hoisted(() => ({ count: 0 }));
vi.mock("./top-layer", () => ({
	canRaise: () => true,
	isRaised: () => true,
	raiseAgain: () => {
		raises.count++;
	},
}));

let clock = 0;
vi.spyOn(performance, "now").mockImplementation(() => clock);
let frames: (() => void)[] = [];
vi.stubGlobal("requestAnimationFrame", (cb: () => void) => frames.push(cb));
function frame(): void {
	const due = frames;
	frames = [];
	for (const cb of due) cb();
}

const { keepOnTop } = await import("./on-top");

function open() {
	const host = document.createElement("div");
	host.getBoundingClientRect = () => ({ height: 120 }) as DOMRect;
	const onTop = keepOnTop(host);
	onTop.drawn();
	const answers: boolean[] = [];
	return { onTop, answers, enter: () => onTop.forKey((ok) => answers.push(ok)) };
}

beforeEach(() => {
	clock = 10_000;
	frames = [];
	raises.count = 0;
});

describe("keepOnTop: Enter", () => {
	it("is taken at once from a menu the browser saw as it opened", () => {
		const { answers, enter } = open();
		clock += 40;
		report(true);
		enter();
		expect(answers).toEqual([true]);
	});

	it("waits for the first report on a menu this new", () => {
		const { answers, enter } = open();
		clock += 20;
		enter();
		expect(answers).toEqual([]);
		clock += 100;
		report(true);
		frame();
		expect(answers).toEqual([true]);
	});

	it("is refused when that report never comes", () => {
		const { answers, enter } = open();
		enter();
		clock += 500;
		frame();
		expect(answers).toEqual([false]);
	});

	it("is refused under a cover, and for a moment after it lifts", () => {
		const { answers, enter } = open();
		report(true);
		clock += 2_000;
		report(false);
		enter();
		clock += 1_000;
		report(true);
		clock += 499;
		enter();
		clock += 1;
		enter();
		expect(answers).toEqual([false, false, true]);
	});

	it("is refused when a cover up since it opened has only just lifted", () => {
		const { answers, enter } = open();
		clock += 800;
		report(true);
		enter();
		expect(answers).toEqual([false]);
	});

	it("says nothing once the menu has closed", () => {
		const { onTop, answers, enter } = open();
		enter();
		onTop.stop();
		clock += 1_000;
		frame();
		expect(answers).toEqual([]);
	});
});

describe("keepOnTop: raising the menu again", () => {
	it("leaves a menu the browser can see alone", () => {
		const { onTop } = open();
		report(true);
		clock += 5_000;
		expect(onTop.keep()).toBe(false);
		expect(raises.count).toBe(0);
	});

	it("raises a covered one, and stops after three that didn't help", () => {
		const { onTop } = open();
		report(true);
		clock += 1_000;
		expect(onTop.keep()).toBe(false);
		report(false);
		for (let i = 0; i < 10; i++) {
			onTop.keep();
			clock += 300;
		}
		expect(raises.count).toBe(3);

		// Seen for a while: whatever covers it next is met afresh.
		report(true);
		clock += 500;
		onTop.keep();
		report(false);
		onTop.keep();
		expect(raises.count).toBe(4);
	});

	it("gives the browser time to report on a menu it has just drawn", () => {
		const { onTop } = open();
		clock += 299;
		expect(onTop.keep()).toBe(false);
		clock += 1;
		expect(onTop.keep()).toBe(true);
	});
});
