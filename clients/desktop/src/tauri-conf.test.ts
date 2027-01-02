import { describe, expect, it } from "vitest";
import raw from "../src-tauri/tauri.conf.json?raw";

const { app } = JSON.parse(raw) as {
	app: {
		windows: { label: string; generalAutofillEnabled?: boolean; allowLinkPreview?: boolean }[];
		security: { csp: string; devCsp: string };
	};
};

describe("every window", () => {
	it("turns off the webview's own form autofill", () => {
		// On by default in WebView2 (Windows), which doesn't always follow autocomplete="off".
		for (const w of app.windows)
			expect([w.label, w.generalAutofillEnabled]).toEqual([w.label, false]);
	});

	it("loads no preview of a link", () => {
		for (const w of app.windows) expect([w.label, w.allowLinkPreview]).toEqual([w.label, false]);
	});
});

describe("the content security policy", () => {
	it("submits no form anywhere", () => {
		// default-src doesn't cover form-action.
		for (const csp of [app.security.csp, app.security.devCsp]) {
			expect(csp.split("; ")).toContain("form-action 'none'");
		}
	});
});
