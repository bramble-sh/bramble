/**
 * @vitest-environment jsdom
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Relayed mode: the top frame hosts our element, but the pick goes straight to the field's frame
// and never passes the content script's early-click guard. So this document keeps it: a click is
// honoured only once the picker has sat still, and the host frame reports every move it makes.
// See docs/autofill.md.

const FIELD_ORIGIN = "https://pci.example";
const MATCH = { id: "entry-1", name: "Personal Visa", secondary: "•••• 4242" };

Element.prototype.scrollIntoView = () => {};

let reportVisible: (isVisible: boolean) => void = () => {
	throw new Error("the picker never observed its visibility");
};
class FakeIntersectionObserver {
	constructor(cb: (entries: { isVisible: boolean }[]) => void) {
		reportVisible = (isVisible) => cb([{ isVisible }]);
	}
	observe(): void {}
	disconnect(): void {}
}
Object.defineProperty(FakeIntersectionObserver.prototype, "trackVisibility", { value: false });
(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeIntersectionObserver;

let clock = 10_000;
vi.spyOn(performance, "now").mockImplementation(() => clock);

let mousedown: ((e: Event) => void) | null = null;
const addEventListener = document.addEventListener.bind(document);
document.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
	if (type === "mousedown") mousedown = fn;
	addEventListener(type, fn, opts);
}) as typeof document.addEventListener;
history.replaceState(
	null,
	"",
	"/autofill-ui.html?relayId=relay-1&parentOrigin=https%3A%2F%2Fmerchant.example",
);
// jsdom's top window is its own parent, so this sees everything posted on the window.
const onWindow: unknown[] = [];
vi.spyOn(window, "postMessage").mockImplementation(((m: unknown) => {
	onWindow.push(m);
}) as typeof window.postMessage);
await import("./autofill-ui");
document.addEventListener = addEventListener;

/** A window message from the field's frame, which in a real tab its page script shares. */
function fromField(data: unknown, ports: MessagePort[] = []): void {
	const e = new MessageEvent("message", { data, origin: FIELD_ORIGIN, source: null });
	Object.defineProperty(e, "ports", { value: ports });
	window.dispatchEvent(e);
}

/** A window message from the host frame, which jsdom makes our parent. */
function fromHost(data: unknown): void {
	window.dispatchEvent(
		new MessageEvent("message", { data, origin: "https://merchant.example", source: window }),
	);
}

function connect(relayId = "relay-1"): { port: MessagePort; received: unknown[] } {
	const { port1, port2 } = new MessageChannel();
	const received: unknown[] = [];
	port1.onmessage = (e) => received.push(e.data);
	fromField({ type: "UI_CONNECT", relayId }, [port2]);
	return { port: port1, received };
}

const settle = () => new Promise((r) => setTimeout(r, 20));
const isPick = (m: unknown) => (m as { type?: string }).type === "UI_PICK";

// The port the UI adopted, kept for the cases after the hand-over.
let adopted: { port: MessagePort; received: unknown[] } | null = null;
afterAll(() => adopted?.port.close());

// Page script shares the field's frame window and hears the UI's announcement, so a window
// message from that frame proves nothing. Only the port the content script hands over may drive
// the picker; anything else gets a dead picker, never a pick.
describe("autofill-ui relayed: who may drive the picker", () => {
	it("ignores rows and keys posted on the window", async () => {
		fromField({ type: "RENDER_MATCHES", matches: [MATCH] });
		fromField({ type: "UI_KEY", key: "ArrowDown" });
		fromField({ type: "UI_KEY", key: "Enter" });
		fromHost({ type: "RENDER_MATCHES", matches: [MATCH] });
		fromHost({ type: "UI_KEY", key: "Enter" });
		await settle();

		expect(document.querySelector("[data-entry-id]")).toBeNull();
		expect(onWindow.filter(isPick)).toEqual([]);
	});

	it("ignores a port offered for another relay", async () => {
		const { port, received } = connect("relay-2");
		port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH] });
		await settle();

		expect(received).toEqual([]);
		expect(document.querySelector("[data-entry-id]")).toBeNull();
		port.close();
	});

	it("takes rows and keys over the port it is handed, and answers there", async () => {
		const { port, received } = connect();
		port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH] });
		port.postMessage({ type: "UI_KEY", key: "ArrowDown" });
		port.postMessage({ type: "UI_KEY", key: "Enter" });

		await vi.waitFor(() =>
			expect(received).toContainEqual({ type: "UI_PICK", entryId: MATCH.id, otpOnly: false }),
		);
		expect(received[0]).toEqual({ type: "UI_CONNECTED" });
		expect(onWindow.filter(isPick)).toEqual([]);
		adopted = { port, received };
	});

	it("does not let a second port take the channel over", async () => {
		const { port, received } = connect();
		port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH] });
		port.postMessage({ type: "UI_KEY", key: "ArrowDown" });
		port.postMessage({ type: "UI_KEY", key: "Enter" });
		await settle();

		expect(received).toEqual([]);
		port.close();
	});

	it("ignores keys posted on the window once connected", async () => {
		const before = adopted!.received.filter(isPick).length;
		fromField({ type: "UI_KEY", key: "ArrowDown" });
		fromField({ type: "UI_KEY", key: "Enter" });
		await settle();

		expect(adopted!.received.filter(isPick)).toHaveLength(before);
		expect(onWindow.filter(isPick)).toEqual([]);
	});
});

function clickRow(selector = "[data-entry-id]"): void {
	const row = document.querySelector(selector);
	if (!row || !mousedown) throw new Error("no row rendered");
	const inner = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
	mousedown(
		new Proxy(inner, {
			get(event, property) {
				if (property === "isTrusted") return true;
				if (property === "target") return row;
				const value = Reflect.get(event, property, event);
				return typeof value === "function" ? value.bind(event) : value;
			},
		}),
	);
}

describe("autofill-ui relayed: a click waits for the picker to sit still", () => {
	let since = 0;
	const picks = () => adopted!.received.slice(since).filter(isPick);

	beforeEach(async () => {
		if (!adopted) throw new Error("the hand-over case did not leave a port");
		document.body.innerHTML = "";
		clock = 10_000;
		adopted.port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH] });
		await vi.waitFor(() => expect(document.querySelector("[data-entry-id]")).not.toBeNull());
		since = adopted.received.length;
		reportVisible(true);
	});

	it("refuses a click just after the rows appear", async () => {
		clock += 100;
		clickRow();
		await settle();

		expect(picks()).toEqual([]);
		// Early, not hidden: the keyboard hint is for an obscured picker.
		expect(document.querySelector(".tp-hint")).toBeNull();
	});

	it("takes a click once the rows have sat still", async () => {
		clock += 600;
		clickRow();

		await vi.waitFor(() =>
			expect(picks()).toEqual([
				{ type: "UI_PICK", entryId: MATCH.id, otpOnly: false, pointer: true },
			]),
		);
	});

	it("refuses a click just after the host frame moves it, then takes one", async () => {
		clock += 600;
		fromHost({ type: "UI_MOVED" });
		clock += 100;
		clickRow();
		await settle();
		expect(picks()).toEqual([]);

		clock += 500;
		clickRow();
		await vi.waitFor(() => expect(picks()).toHaveLength(1));
	});

	// The host's watchdog hit-tests the frame, which a pointer-events: none decoy passes. Only the
	// browser's own visibility check sees it, and only this document can ask for it.
	it("refuses a click while the browser reports it obscured, and says it was covered", async () => {
		clock += 600;
		reportVisible(false);
		clickRow();
		await settle();

		expect(picks()).toEqual([]);
		expect(document.querySelector(".tp-hint")?.textContent).toBe("pickerCovered");
	});

	it("refuses a click just after the browser starts vouching, then takes one", async () => {
		reportVisible(false);
		clock += 600;
		reportVisible(true);
		clock += 100;
		clickRow();
		await settle();
		expect(picks()).toEqual([]);
		expect(document.querySelector(".tp-hint")).toBeNull();

		clock += 500;
		// A repeat report while it stays visible keeps the clock.
		reportVisible(true);
		clickRow();
		await vi.waitFor(() => expect(picks()).toHaveLength(1));
	});

	// The field's frame acts on these as they arrive, so this document is their only check too.
	it.each([
		["the locked row", { type: "RENDER_LOCKED" }, "[data-tp-popout]", "UI_POPOUT"],
		[
			"New login",
			{ type: "RENDER_MATCHES", matches: [MATCH], newLogin: true },
			"[data-tp-new-login]",
			"UI_NEW_LOGIN",
		],
	])("holds a click on %s to the same rules", async (_, render, selector, answer) => {
		const answers = () =>
			adopted!.received.slice(since).filter((m) => (m as { type?: string }).type === answer);
		adopted!.port.postMessage(render);
		await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
		clock += 100;
		clickRow(selector);
		clock += 500;
		reportVisible(false);
		clickRow(selector);
		await settle();
		expect(answers()).toEqual([]);

		reportVisible(true);
		clock += 600;
		clickRow(selector);
		await vi.waitFor(() => expect(answers()).toHaveLength(1));
	});

	it("does not hold keyboard picks to it without a top layer to put the menu in", async () => {
		reportVisible(false);
		pressEnter();

		await vi.waitFor(() =>
			expect(picks()).toEqual([{ type: "UI_PICK", entryId: MATCH.id, otpOnly: false }]),
		);
	});

	function pressEnter(): void {
		adopted!.port.postMessage({ type: "UI_KEY", key: "ArrowDown" });
		adopted!.port.postMessage({ type: "UI_KEY", key: "Enter" });
	}

	// No content script sees a relayed pick, so Enter is held to the browser's report here.
	describe("in a browser with a top layer", () => {
		beforeEach(() => {
			Object.defineProperty(HTMLElement.prototype, "popover", { value: null, configurable: true });
			reportVisible(false);
		});
		afterEach(() => {
			Reflect.deleteProperty(HTMLElement.prototype, "popover");
		});

		it("takes Enter from a menu seen since it opened", async () => {
			clock += 40;
			reportVisible(true);
			pressEnter();
			await vi.waitFor(() => expect(picks()).toHaveLength(1));
		});

		it("waits for the first report on a new menu", async () => {
			pressEnter();
			await settle();
			expect(picks()).toEqual([]);
			clock += 100;
			reportVisible(true);
			await vi.waitFor(() => expect(picks()).toHaveLength(1));
		});

		it("refuses Enter under a cover, and just after it lifts", async () => {
			clock += 600;
			pressEnter();
			await vi.waitFor(() =>
				expect(document.querySelector(".tp-hint")?.textContent).toBe("pickerCovered"),
			);
			reportVisible(true);
			clock += 499;
			pressEnter();
			await settle();
			expect(picks()).toEqual([]);

			clock += 1;
			pressEnter();
			await vi.waitFor(() => expect(picks()).toHaveLength(1));
		});

		// The page shares the host's window, so it can say the menu was raised as often as it likes.
		it("forgets it was visible when told to look again", async () => {
			reportVisible(true);
			clock += 600;
			fromHost({ type: "UI_RAISED" });
			pressEnter();
			await settle();
			expect(picks()).toEqual([]);
		});
	});
});
