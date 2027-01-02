/// <reference types="chrome" />

import { api } from "./platform-api";

// "Immediate" auto-lock support (page side). While an extension view (popup, pop-out
// window, options page) is open it holds a runtime port; the background locks the vault
// when the last such port disconnects (see background/view-lock.ts). A real page close
// tears down this context and disconnects the port for good; if the service worker
// recycles under a still-open view instead, we reconnect so the view keeps counting.
const VIEW_PORT = "tp-view"; // must match background/view-lock.ts
const VIEW_FINISHED = "finished"; // must match background/view-lock.ts

let port: chrome.runtime.Port | undefined;
let finished = false;

export function connectViewPort(): void {
	try {
		port = api.runtime.connect({ name: VIEW_PORT });
		if (finished) port.postMessage(VIEW_FINISHED);
		const connectedAt = Date.now();
		port.onDisconnect.addListener(() => {
			// Fires when the SW recycles while this view is still open (a real page close
			// destroys this context first, so it never runs then). Reconnect at once, since the
			// background can't hear this view close until then; but after a beat if the port didn't
			// last, so a momentarily-unavailable runtime doesn't spin in a tight loop.
			setTimeout(connectViewPort, Date.now() - connectedAt < 1_000 ? 500 : 0);
		});
	} catch {
		// No runtime (e.g. a non-extension context): nothing to hold open.
	}
}

/** This view is done with the vault: a setup tab on its finished screen, which stays open until
 * someone closes it and would otherwise hold off the lock. */
export function finishView(): void {
	finished = true;
	try {
		port?.postMessage(VIEW_FINISHED);
	} catch {
		// Disconnected by a background restart: the reconnect says it instead.
	}
}
