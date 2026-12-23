// What the window needs that the platform does not give us.
//
// Both shortcuts exist because `muda`, the menu library under Tauri, documents its `close_window`
// and `quit` predefined items as **unsupported on Linux**. So the menu carries no Ctrl-W and no
// Ctrl-Q there however it is built, and removing the menu bar cost nothing that was working. The
// keystrokes have to be handled where they land instead, which is here.
//
// macOS is excluded from the shortcuts and the tray theming: its menu supplies Cmd-W and Cmd-Q
// properly, and its tray inverts a template icon by itself. Stray file drops are ignored on every
// platform.

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow, type Window } from "@tauri-apps/api/window";
import { useEffect, useState, useSyncExternalStore } from "react";
import { onVaultStateChange } from "./adapters/vault-session";

export const isWindows = navigator.userAgent.includes("Windows");
export const isMac = navigator.userAgent.includes("Macintosh");

// Module scope, not Root state, so the maximized listener keys on one stable Window reference.
export const mainWindow: Window | null = isWindows ? getCurrentWindow() : null;

let customTitleBar = false;
const titleBarListeners = new Set<() => void>();

export function isCustomTitleBarActive(): boolean {
	return customTitleBar;
}

export async function resolveWindowTitleBar(): Promise<void> {
	if (!isWindows && !isMac) return;
	customTitleBar = await invoke<boolean>("window_title_bar_get").catch(() => false);
}

export function getWindowTitleBar(): Promise<boolean> {
	return invoke<boolean>("window_title_bar_get");
}

export async function setWindowTitleBar(custom: boolean): Promise<void> {
	await invoke("window_title_bar_set", { custom });
	if (isWindows && customTitleBar !== custom) {
		customTitleBar = custom;
		for (const listener of titleBarListeners) listener();
	}
}

export function useCustomTitleBar(): boolean {
	return useSyncExternalStore((cb) => {
		titleBarListeners.add(cb);
		return () => {
			titleBarListeners.delete(cb);
		};
	}, isCustomTitleBarActive);
}

/**
 * Ctrl-W closes to the tray and Ctrl-Q quits, matching what the menu would have done.
 *
 * Not registered as global shortcuts: those are grabbed system-wide, and a password manager
 * swallowing Ctrl-W for every other application would be hostile.
 */
export function installWindowShortcuts() {
	if (isMac) return;
	window.addEventListener("keydown", (event) => {
		if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
		const key = event.key.toLowerCase();
		if (key !== "w" && key !== "q") return;
		event.preventDefault();
		// Quit is deliberate and unrecoverable-ish (the schedule stops with the process), where
		// closing just hides. Both are what the platform's own accelerators mean.
		void invoke(key === "w" ? "hide_to_tray" : "quit_app").catch(() => {});
	});
}

/**
 * A file dropped anywhere but a drop box does nothing, and so does a link dropped anywhere but a
 * text field. The window turns Tauri's own drop handling off (`dragDropEnabled` in
 * tauri.conf.json) so the icon picker's box gets the file, which on Windows only works that way;
 * the webview would otherwise open a stray drop in place of the app.
 */
export function ignoreStrayDrops() {
	for (const type of ["dragover", "drop"] as const) {
		window.addEventListener(type, (event) => {
			// A drop box has already taken its own.
			if (event.defaultPrevented || !event.dataTransfer) return;
			// Text dragged into a field still lands.
			if (!event.dataTransfer.types.includes("Files") && takesText(event.composedPath()[0])) return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "none";
		});
	}
}

function takesText(target: EventTarget | undefined): boolean {
	if (target instanceof HTMLTextAreaElement) return true;
	if (target instanceof HTMLInputElement) return !NOT_TEXT.has(target.type);
	return target instanceof HTMLElement && target.isContentEditable;
}

const NOT_TEXT = new Set([
	"button",
	"checkbox",
	"color",
	"file",
	"hidden",
	"image",
	"radio",
	"range",
	"reset",
	"submit",
]);

/**
 * The lock screen stays at the default size and an open vault takes the size it was last left at
 * (src-tauri/src/window_bounds.rs).
 */
export function sizeWindowToVault(): () => void {
	return onVaultStateChange((locked) => {
		void invoke("window_vault_shown", { shown: !locked }).catch(() => {});
	});
}

/**
 * Keep the tray icon legible against the panel.
 *
 * The icon ships as a macOS template: pure black pixels carrying their shape in the alpha channel,
 * which macOS inverts to suit the menu bar. Nobody does that for us on Linux, so ayatana draws
 * black-on-black in a dark panel. The app already resolves light versus dark and writes it to the
 * root element's class list, so watching that is both free and correct: it follows the OS while
 * the theme is "system" and follows the user once they pick one.
 */
export function syncTrayTheme() {
	if (isMac) return;
	const root = document.documentElement;
	let last: boolean | undefined;
	let queued: ReturnType<typeof setTimeout> | undefined;
	const push = () => {
		const dark = root.classList.contains("dark");
		if (dark === last) return;
		last = dark;
		void invoke("tray_theme", { dark }).catch(() => {});
	};
	// Coalesced, and kept off the first paint. Repainting the tray is expensive on Linux: the icon
	// cannot be passed as bytes, so it goes to disk and the panel reloads it. The theme provider
	// settles the class in the same tick it mounts, so an immediate call competes with showing the
	// window for the first time. A tray icon that is correct a moment later costs nothing; a
	// stuttering launch is the thing people notice.
	const schedule = () => {
		clearTimeout(queued);
		queued = setTimeout(push, 250);
	};
	schedule();
	new MutationObserver(schedule).observe(root, { attributes: true, attributeFilter: ["class"] });
}

// Snap layouts, Win+arrow and edge-drag all change maximize without toggleMaximize firing.
// onResized, not the TauriEvent.WINDOW_RESIZED app event: that one fires for every window,
// including Quick Access, and the main window's state has no business following the panel's.
export function useMaximized(win: Window | null): boolean {
	const [maximized, setMaximized] = useState(false);
	useEffect(() => {
		if (!win) return;
		let alive = true;
		const sync = () => {
			void win.isMaximized().then(
				(value) => {
					if (alive) setMaximized(value);
				},
				() => {},
			);
		};
		sync();
		const unlisten = win.onResized(sync).catch(() => null);
		return () => {
			alive = false;
			void unlisten.then((off) => {
				off?.();
			});
		};
	}, [win]);
	return maximized;
}
