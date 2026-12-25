/// <reference types="chrome" />

import { browserName, defaultDeviceLabel } from "@core/util/device-label";
import { api } from "./platform-api";

type BrowserInfo = { name?: string; zen?: unknown };
type Runtime = { getBrowserInfo?: () => Promise<BrowserInfo> };
type Nav = { vendor?: string; userAgentData?: unknown; brave?: unknown };

/**
 * The browser's own name, where its user agent borrows another's. Zen and other Firefox forks send
 * Firefox's: getBrowserInfo names a fork that renames itself, and Zen keeps "Firefox" there but adds
 * its own field. Orion runs both add-ons on WebKit behind a Firefox or Chrome user agent: it has
 * neither Firefox's getBrowserInfo nor Chromium's userAgentData, and WebKit names Apple as vendor.
 * Safari looks the same, but serves extension pages from its own scheme.
 */
export async function extensionBrowserName(
	runtime: Runtime = api.runtime as Runtime,
	nav: Nav = navigator as Nav,
	ua: string = navigator.userAgent,
	protocol: string = globalThis.location?.protocol ?? "",
): Promise<string> {
	if (onSafari(protocol)) return "Safari";
	if (typeof runtime.getBrowserInfo === "function") {
		const info = await runtime.getBrowserInfo().catch(() => undefined);
		if (info?.zen) return "Zen";
		if (info?.name && info.name !== "Firefox") return info.name;
		return "Firefox";
	}
	return appleVendor(nav) ? "Orion" : browserName(ua, nav);
}

/** Safari, which serves extension pages from its own scheme. */
export function onSafari(protocol: string = globalThis.location?.protocol ?? ""): boolean {
	return protocol === "safari-web-extension:";
}

/** WebKit names Apple as vendor. A service worker has no vendor, and lacks Chromium's userAgentData. */
function appleVendor(nav: Nav): boolean {
	return nav.vendor === undefined ? !("userAgentData" in nav) : /^Apple/.test(nav.vendor);
}

/** WebKit running this add-on, whichever browser it says it is. Search gives the add-on Chrome's
 * vendor, userAgentData and user agent, but that user agent keeps WebKit's AppleWebKit/605, where
 * Chromium's says 537.36. */
export function runsOnWebKit(
	nav: Nav = navigator as Nav,
	ua: string = navigator.userAgent,
): boolean {
	return appleVendor(nav) || /AppleWebKit\/605\./.test(ua);
}

/** "Zen on Mac", as the roster and the desktop app list this browser. */
export async function extensionDeviceLabel(): Promise<string> {
	return defaultDeviceLabel(navigator.userAgent, await extensionBrowserName());
}
