/** @vitest-environment happy-dom */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (_cmd: string, _args?: unknown) => {});
vi.mock("@tauri-apps/api/core", () => ({
	invoke: (cmd: string, args?: unknown) => invoke(cmd, args),
}));

const { openLinksInBrowser } = await import("./open-links");

// Whether the handler stopped the webview's own navigation, read before the test stops it anyway.
let blocked = false;
beforeAll(() => {
	openLinksInBrowser();
	window.addEventListener("click", (e) => {
		blocked = e.defaultPrevented;
		e.preventDefault();
	});
});
afterEach(() => {
	invoke.mockClear();
	document.body.innerHTML = "";
});

function click(html: string, init: MouseEventInit = {}) {
	document.body.innerHTML = html;
	const inner = document.querySelector("[data-hit]") ?? document.querySelector("a");
	const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
	inner?.dispatchEvent(event);
}

describe("links in the vault window", () => {
	it("open a new-tab web link in the browser, from the icon inside it too", () => {
		click('<a href="https://example.com/login" target="_blank"><svg data-hit></svg></a>');
		expect(blocked).toBe(true);
		expect(invoke).toHaveBeenCalledExactlyOnceWith("open_link", {
			url: "https://example.com/login",
		});
	});

	it("open a plain link only when Ctrl- or Shift-clicked", () => {
		click('<a href="https://example.com/">x</a>');
		expect(invoke).not.toHaveBeenCalled();
		click('<a href="https://example.com/">x</a>', { ctrlKey: true });
		expect(invoke).toHaveBeenCalledOnce();
	});

	it("leave other schemes, handled clicks and other buttons alone", () => {
		click('<a href="mailto:support@bramble.sh" target="_blank">x</a>');
		click('<a href="https://example.com/" target="_blank">x</a>', { button: 1 });
		document.body.innerHTML = '<a href="https://example.com/" target="_blank">x</a>';
		const link = document.querySelector("a");
		link?.addEventListener("click", (e) => e.preventDefault());
		link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		expect(invoke).not.toHaveBeenCalled();
	});
});
