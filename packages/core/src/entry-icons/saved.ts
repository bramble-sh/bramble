// An icon saved on an entry: one the user picked, or one fetched from the site (step 4). See docs/entry-icons.md, "Icons saved on the entry".
//
// No pack import here: the sync combine rule reads `iconRank`, and the combine rules are a wire
// protocol, so they can't depend on which icons a build happens to ship.

import { base64ToBytes } from "../util/bytes";
import { iconBytesOk } from "./icon-bytes";

export type EntryIconSource = "user" | "fetched";
export type EntryIconType = "image/webp" | "image/png";

export type EntryIcon =
	| { source: EntryIconSource; type: EntryIconType; data: string }
	| { source: "builtin"; key: string };

/** The most an icon's image may take, decoded. Encoding lowers the quality until it fits. */
export const ICON_MAX_BYTES = 4096;

const SOURCES = new Set<string>(["user", "fetched"]);
const TYPES = new Set<string>(["image/webp", "image/png"]);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** A pack key: a lowercase domain. */
const KEY = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/** `value` as a saved icon, or null when it isn't one: anything a sync or an older build might
 *  hand over is checked before it reaches a data URL. */
export function entryIcon(value: unknown): EntryIcon | null {
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	if (v.source === "builtin") {
		return typeof v.key === "string" && KEY.test(v.key) ? { source: "builtin", key: v.key } : null;
	}
	if (typeof v.source !== "string" || !SOURCES.has(v.source)) return null;
	if (typeof v.type !== "string" || !TYPES.has(v.type)) return null;
	if (typeof v.data !== "string" || !BASE64.test(v.data)) return null;
	if (v.data.length > Math.ceil(ICON_MAX_BYTES / 3) * 4) return null;
	return { source: v.source as EntryIconSource, type: v.type as EntryIconType, data: v.data };
}

/** Whether the user chose it, so it wins over the pack and over anything automatic. */
export function isUserIcon(icon: EntryIcon | null): boolean {
	return icon?.source === "user" || icon?.source === "builtin";
}

/** How a sync weighs one side's icon against the other's: the user's choice beats an automatic
 *  icon or none. Reads the raw value, so a malformed one weighs as none. */
export function iconRank(value: unknown): number {
	return isUserIcon(entryIcon(value)) ? 1 : 0;
}

/** An image icon as a data URL, for an `<img>`, or null when its bytes aren't an icon. */
export function iconDataUrl(icon: Extract<EntryIcon, { data: string }>): string | null {
	return iconBytesOk(icon.type, base64ToBytes(icon.data))
		? `data:${icon.type};base64,${icon.data}`
		: null;
}
