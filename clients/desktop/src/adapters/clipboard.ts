import type { ClipboardAdapter } from "@core/adapters/clipboard";
import { clipboardClearMs, PREF_CLIPBOARD_SECONDS } from "@core/hooks/usePrefs";
import { invoke } from "@tauri-apps/api/core";
import { desktopStorage } from "./storage";

export const desktopClipboard: ClipboardAdapter = {
	async copy(text: string) {
		// As long as Settings' "Clipboard auto-clear" says, read at each copy. Expiration runs
		// in Rust so closing the window to the tray on Wayland does not cancel the timer.
		const clearAfterMs = clipboardClearMs(
			await desktopStorage.getMeta(PREF_CLIPBOARD_SECONDS).catch(() => null),
		);
		await invoke("clipboard_write", { text, clearAfterMs });
	},
};
