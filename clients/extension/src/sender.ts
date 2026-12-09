/// <reference types="chrome" />

import { api } from "./platform-api";

// chrome-extension://<id>, computed once. Extension pages (background SW / offscreen /
// popup / options) message from here; a content script messages from the page origin.
const EXTENSION_ORIGIN = new URL(api.runtime.getURL("")).origin;

/**
 * True for a document of this extension, never a content script. The origin is the
 * authoritative discriminator: a content script carries the page origin, while every extension
 * page carries the extension origin - even a popout or options page hosted in a tab (so
 * sender.tab must NOT be used to reject). Falls back to the same-extension id, tab-free, only
 * when origin and url are both absent, so a legit caller is never locked out. See
 * docs/sec-audit-7726.md (A3).
 *
 * This includes the extension pages a web page hosts in a frame (the picker, the save card's
 * Username box). Privileged routes want `isExtensionSender`, which leaves those out.
 */
export function isExtensionDocument(sender: chrome.runtime.MessageSender): boolean {
	const src = sender.origin ?? sender.url ?? "";
	if (src) return src === EXTENSION_ORIGIN || src.startsWith(`${EXTENSION_ORIGIN}/`);
	return sender.id === api.runtime.id && !sender.tab;
}

/**
 * True only for an extension context (background SW / offscreen / popup / options / popout).
 * An extension page framed in a web page is refused: the page around it chooses when it loads and
 * what it is shown, so it holds none of the extension's privileges.
 */
export function isExtensionSender(sender: chrome.runtime.MessageSender): boolean {
	return isExtensionDocument(sender) && !sender.frameId;
}
