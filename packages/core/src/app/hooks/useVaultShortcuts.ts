import { useEffect } from "react";
import { useCan } from "../../context/PlatformContext";
import { useVaultActions } from "../../hooks/useVault";
import { isMac } from "../../util/device-label";
import { commandLetter, formatShortcut } from "../../util/shortcut";
import { leaveVault, pressSave } from "../entry-save";

/** Ctrl/Cmd+L locks the vault, Ctrl/Cmd+S saves the entry form. Mount only while the vault is open. */
export function useVaultShortcuts(): void {
	const enabled = useCan("vaultShortcuts");
	const { lock } = useVaultActions();

	useEffect(() => {
		if (!enabled) return;
		const mac = isMac();
		const onKey = (e: KeyboardEvent) => {
			// Taken already (recording the Quick Access shortcut), or an input method's.
			if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
			const letter = commandLetter(e, mac);
			if (letter !== "l" && letter !== "s") return;
			// With nothing to save too: the browser would offer to write the page to a file.
			e.preventDefault();
			if (e.repeat) return;
			if (letter === "l") void leaveVault(lock);
			// A dialog over the form holds changes the form doesn't have yet.
			else if (!document.querySelector('[aria-modal="true"]')) pressSave();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [enabled, lock]);
}

type Letter = "L" | "S";

/** How a shortcut is written here ("⌘L", "Ctrl+L"). Null where the app has none. */
export function useShortcutKeys(): ((letter: Letter) => string) | null {
	return useCan("vaultShortcuts")
		? (letter) => formatShortcut(`CmdOrCtrl+${letter}`, isMac())
		: null;
}

/** Adds a button's keys to its tooltip ("Lock vault (⌘L)"), where the app has these shortcuts. */
export function useTitleWithKeys(): (title: string, letter: Letter) => string {
	const keys = useShortcutKeys();
	// The left-to-right mark keeps ⌘ before its letter in a right-to-left tooltip.
	return (title, letter) => (keys ? `${title} (\u200e${keys(letter)})` : title);
}
