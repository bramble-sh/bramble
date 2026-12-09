import { describe, expect, it } from "vitest";
import raw from "../src-tauri/capabilities/default.json?raw";
import panelRaw from "../src-tauri/capabilities/spotlight.json?raw";
import autoLockSource from "./auto-lock.ts?raw";
import panelSource from "./spotlight.tsx?raw";

describe("the main window's permissions", () => {
	it("may open web links in the browser", () => {
		// tauri-plugin-opener sends every target="_blank" link to open_url, which refuses a URL
		// outside a granted scope: without one, "Add time" and the issues link open nothing.
		const { permissions } = JSON.parse(raw) as { permissions: unknown[] };
		expect(permissions).toContainEqual({
			identifier: "opener:allow-open-url",
			allow: expect.arrayContaining([{ url: "https://*" }]),
		});
	});

	it("may not open a save panel itself", () => {
		// The shell asks where to save and grants the path for one write (shell_choose_save), so
		// a script in the window never names a path to write to.
		const { permissions } = JSON.parse(raw) as { permissions: unknown[] };
		expect(permissions).not.toContain("dialog:allow-save");
		expect(permissions).not.toContain("dialog:default");
	});
});

describe("the quick-access panel's permissions", () => {
	it("grant each of the app's commands the panel calls, and no other", () => {
		// The app's own commands are checked per window (build.rs names them all), so one the panel
		// starts calling without a grant here is refused, and one granted here it never calls is
		// surface a page's text in the panel could reach.
		const called = new Set<string>();
		for (const [, first] of `${panelSource}\n${autoLockSource}`.matchAll(
			/\binvoke(?:<[^>]*>)?\(([^,)]*)/g,
		)) {
			for (const [, name] of (first ?? "").matchAll(/"([a-z0-9_]+)"/g)) {
				called.add(`allow-${name?.replaceAll("_", "-")}`);
			}
		}
		const { permissions } = JSON.parse(panelRaw) as { permissions: unknown[] };
		const granted = permissions.filter((p) => typeof p === "string" && !p.includes(":"));
		expect(called.size).toBeGreaterThan(5);
		expect(new Set(granted)).toEqual(called);
	});
});
