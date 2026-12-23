import type { Target } from "@core/flags";
import { onSafari } from "./browser-name";

/** Build target, by the scheme extension pages are served from: moz-extension:// is Firefox,
 * safari-web-extension:// is Safari, and everything else is chromium. */
export const extensionTarget: Target =
	typeof location === "undefined"
		? "chromium"
		: location.protocol === "moz-extension:"
			? "firefox"
			: onSafari(location.protocol)
				? "safari"
				: "chromium";
