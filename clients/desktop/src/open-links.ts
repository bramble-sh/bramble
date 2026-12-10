import { invoke } from "@tauri-apps/api/core";

/** Opens a web link meant for a new tab (or Ctrl/Shift-clicked) in the user's browser, as
 * tauri-plugin-opener's click handler did, but through the shell's `open_link` (#341). */
export function openLinksInBrowser(target: Window = window) {
	target.addEventListener("click", (event) => {
		if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey) return;
		const link = event
			.composedPath()
			.find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
		if (!link?.href || (link.target !== "_blank" && !event.ctrlKey && !event.shiftKey)) return;
		const url = new URL(link.href);
		if (url.protocol !== "https:" && url.protocol !== "http:") return;
		event.preventDefault();
		void invoke("open_link", { url: url.href }).catch((e) =>
			console.error("[links] not opened:", e),
		);
	});
}
