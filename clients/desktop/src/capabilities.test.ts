/** @vitest-environment happy-dom */
import { getVersion } from "@tauri-apps/api/app";
import { emit, listen } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { getCurrentWindow, Window } from "@tauri-apps/api/window";
import { clear, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { debug, error, info, warn } from "@tauri-apps/plugin-log";
import { relaunch } from "@tauri-apps/plugin-process";
import { check } from "@tauri-apps/plugin-updater";
import { describe, expect, it } from "vitest";
import raw from "../src-tauri/capabilities/default.json?raw";
import panelRaw from "../src-tauri/capabilities/spotlight.json?raw";

/** This app's code by path. Core and the theme never import Tauri: only these files call it. */
const SOURCES = import.meta.glob<string>(["./**/*.{ts,tsx}", "!./**/*.test.*"], {
	query: "?raw",
	import: "default",
	eager: true,
});

/** The app's own files a window loads, from its entry on. */
function modulesOf(entry: string): string[] {
	const seen = new Map<string, string>();
	const queue = [entry];
	for (let path = queue.pop(); path; path = queue.pop()) {
		const source = SOURCES[path];
		if (seen.has(path) || source === undefined) continue;
		seen.set(path, source);
		for (const [, specifier] of source.matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)"/g)) {
			const { pathname } = new URL(specifier ?? "", `file:///${path}`);
			queue.push(`.${pathname}.ts`, `.${pathname}.tsx`);
		}
	}
	return [...seen.values()];
}

/** What the app imports from Tauri, each called as the app calls it. A new import goes here too:
 * a call with no permission is refused only in the running app. */
const TAURI: Record<string, () => unknown> = {
	getVersion,
	emit: () => emit("e"),
	listen: async () => (await listen("e", () => {}))(),
	getCurrentWindow,
	isFocused: () => getCurrentWindow().isFocused(),
	onFocusChanged: async () => (await getCurrentWindow().onFocusChanged(() => {}))(),
	clear,
	writeText: () => writeText("t"),
	ask: () => ask("t"),
	message: () => message("t"),
	debug: () => debug("t"),
	info: () => info("t"),
	warn: () => warn("t"),
	error: () => error("t"),
	relaunch,
	check,
	// The app's own commands, which each window's permissions name apart from these.
	invoke: () => {},
	Channel: () => {},
};

/** The Tauri and plugin commands the window at `entry` calls, as "plugin:event|listen". */
async function pluginCalls(entry: string): Promise<string[]> {
	const used = new Set<string>();
	for (const source of modulesOf(entry)) {
		const imports = [...source.matchAll(/import (type )?\{([^}]*)\} from "@tauri-apps\/[^"]+"/g)];
		// Any other form of import would go unread here.
		expect(imports.length).toBe(source.match(/"@tauri-apps\//g)?.length ?? 0);
		for (const [, typeOnly, list] of imports) {
			if (typeOnly) continue;
			const names = (list ?? "").split(",").map((n) => n.trim().split(" as ")[0] ?? "");
			for (const name of names) if (name && !name.startsWith("type ")) used.add(name);
			if (!names.includes("getCurrentWindow")) continue;
			for (const [, method] of source.matchAll(/\.(\w+)\(/g)) {
				if (method && Object.hasOwn(Window.prototype, method)) used.add(method);
			}
		}
	}
	const commands = new Set<string>();
	mockWindows("main");
	mockIPC((cmd) => {
		commands.add(cmd);
		return null;
	});
	for (const name of used) {
		expect(Object.keys(TAURI)).toContain(name);
		await TAURI[name]?.();
	}
	return [...commands].sort();
}

/** A capability's Tauri and plugin permissions, each as the one command it allows. A set, or any
 * other form, stays as it is written and so matches no call. */
function pluginGrants(capability: string): string[] {
	const { permissions } = JSON.parse(capability) as { permissions: unknown[] };
	return permissions
		.map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
		.filter((p) => p.includes(":"))
		.map((p) => {
			const [, plugin, command] = /^(?:core:)?([a-z-]+):allow-([a-z-]+)$/.exec(p) ?? [];
			return command ? `plugin:${plugin}|${command.replaceAll("-", "_")}` : p;
		})
		.sort();
}

describe("the main window's permissions", () => {
	it("opens links only through the app's open_link", () => {
		// It takes web links alone and starts the browser outside an AppImage's environment (#341).
		const { permissions } = JSON.parse(raw) as { permissions: unknown[] };
		expect(JSON.stringify(permissions)).not.toContain("opener:");
	});

	it("may not open a save panel itself", () => {
		// The shell asks where to save and grants the path for one write (shell_choose_save), so
		// a script in the window never names a path to write to.
		const { permissions } = JSON.parse(raw) as { permissions: unknown[] };
		expect(permissions).not.toContain("dialog:allow-save");
		expect(permissions).not.toContain("dialog:default");
	});

	it("grant each Tauri and plugin command its code calls, and no other", async () => {
		const calls = await pluginCalls("./main.tsx");
		expect(calls.length).toBeGreaterThan(5);
		expect(pluginGrants(raw)).toEqual(calls);
	});
});

describe("the quick-access panel's permissions", () => {
	it("grant each of the app's commands the panel calls, and no other", () => {
		// The app's own commands are checked per window (build.rs names them all), so one the panel
		// starts calling without a grant here is refused, and one granted here it never calls is
		// surface a page's text in the panel could reach.
		const called = new Set<string>();
		for (const [, first] of modulesOf("./spotlight.tsx")
			.join("\n")
			.matchAll(/\binvoke(?:<[^>]*>)?\(([^,)]*)/g)) {
			for (const [, name] of (first ?? "").matchAll(/"([a-z0-9_]+)"/g)) {
				called.add(`allow-${name?.replaceAll("_", "-")}`);
			}
		}
		const { permissions } = JSON.parse(panelRaw) as { permissions: unknown[] };
		const granted = permissions.filter((p) => typeof p === "string" && !p.includes(":"));
		expect(called.size).toBeGreaterThan(5);
		expect(new Set(granted)).toEqual(called);
	});

	it("grant no Tauri or plugin command, since the panel calls none", async () => {
		// Events among them: every window's listeners get every event, whoever it was sent to.
		expect(await pluginCalls("./spotlight.tsx")).toEqual([]);
		expect(pluginGrants(panelRaw)).toEqual([]);
	});
});
