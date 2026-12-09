import { registerPlugin } from "@capacitor/core";

// Where a foldable's fold runs down the page, from Fold.swift: the iPhone Duo opened out like a
// book. See docs/mobile-port.md ("iPhone Duo").
interface FoldPlugin {
	get(): Promise<Fold>;
	addListener(event: "change", cb: (fold: Fold) => void): Promise<{ remove: () => Promise<void> }>;
}

/** The fold's distance in CSS px from the left of the page's safe area, or none down the page. */
interface Fold {
	x?: number;
}

const Native = registerPlugin<FoldPlugin>("Fold");

function apply(fold: Fold): void {
	const root = document.documentElement;
	if (typeof fold.x === "number") {
		root.style.setProperty("--fold-x", `${fold.x}px`);
		root.dataset.fold = "";
	} else {
		root.style.removeProperty("--fold-x");
		delete root.dataset.fold;
	}
}

/** Keeps `data-fold` and `--fold-x` on <html> where the fold is, for the vault's two panes to meet
 * at it. A build without the plugin (Android, the web preview) rejects both and sets neither. */
export function followFold(): void {
	Native.get().then(apply, () => {});
	Native.addListener("change", apply).catch(() => {});
}
