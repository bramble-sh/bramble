// The built-in icon pack: which site a login is for (or a card's network), and that site's icon in
// the pack's sprite sheets. See docs/entry-icons.md. The pack is built by scripts/entry-icons/pack.ts.

import type { CSSProperties } from "react";
import { cardBrand, cardBrandNamed } from "../util/card";
import { withScheme } from "../util/url";
import pack from "./pack/index.json";
import sprite from "./pack/sprite.webp";
import darkSprite from "./pack/sprite-dark.webp";

interface Sheet {
	cols: number;
	rows: number;
}

interface Pack {
	/** A tile's side and the clear pixels between tiles, in sheet pixels. */
	size: number;
	gap: number;
	/** The main sheet, then the dark one. */
	sheets: Sheet[];
	icons: Record<string, number[]>;
	names: Record<string, string>;
	aliases: Record<string, string>;
}

const PACK: Pack = pack;
const NO_SHEET: Sheet = { cols: 1, rows: 1 };

export interface BuiltinIcon {
	/** The pack's key for it, e.g. `github.com`. */
	key: string;
	/** Its tile in the main sheet. */
	at: number;
	/** Its tile in the dark sheet, when the main one doesn't show on dark. */
	dark?: number;
}

const own = (record: Record<string, unknown>, key: string) => Object.hasOwn(record, key);

/**
 * The pack's icon for `host`: the host itself, then each parent in turn (`accounts.google.com`,
 * then `google.com`), an alias at any step pointing elsewhere. The pack never holds a public
 * suffix, so walking up can't reach an icon meant for a whole suffix.
 */
export function builtinIcon(host: string): BuiltinIcon | null {
	let name = host.trim().toLowerCase().replace(/\.$/, "");
	while (name.includes(".")) {
		const key = own(PACK.aliases, name) ? PACK.aliases[name] : name;
		const icon = key ? packIcon(key) : null;
		if (icon) return icon;
		name = name.slice(name.indexOf(".") + 1);
	}
	return null;
}

/** The pack's icon under exactly `key`, as for one the user picked from the pack. */
export function packIcon(key: string): BuiltinIcon | null {
	if (!own(PACK.icons, key)) return null;
	const [at, dark] = PACK.icons[key] as number[];
	return dark === undefined ? { key, at: at as number } : { key, at: at as number, dark };
}

/** The site a login is for: the host of its first web address, else its first passkey's relying
 *  party. App URIs (`android://...`) name a package, not a site. */
export function loginSite(login: {
	urls?: readonly string[];
	passkeys?: readonly { rpId: string }[];
}): string | undefined {
	for (const url of login.urls ?? []) {
		try {
			const { protocol, hostname } = new URL(withScheme(url.trim()));
			if ((protocol === "https:" || protocol === "http:") && hostname) return hostname;
		} catch {
			// Not a URL; try the next one.
		}
	}
	return login.passkeys?.find((p) => p.rpId)?.rpId;
}

/** Each card network's own site, whose icon in the pack is the network's logo. */
const CARD_NETWORK_SITES: Record<string, string> = {
	Visa: "visa.com",
	Mastercard: "mastercard.com",
	Amex: "americanexpress.com",
	Discover: "discover.com",
	JCB: "global.jcb",
	"Diners Club": "dinersclub.com",
	UnionPay: "unionpayintl.com",
	Interac: "interac.ca",
	girocard: "girocard.eu",
};

/** The site whose icon a payment card shows: its network's, from the brand it was saved with
 *  (an import's free text, "American Express") or else its number. */
export function cardSite(card: { brand?: string; number: string }): string | undefined {
	const brand = (card.brand && cardBrandNamed(card.brand)) || cardBrand(card.number);
	return brand && own(CARD_NETWORK_SITES, brand) ? CARD_NETWORK_SITES[brand] : undefined;
}

/** Where tile `i` sits in a sheet, as background size and position percentages, so the same
 *  sheet draws at any tile size. For a sheet `span` pixels across, a percentage position p puts
 *  the sheet's pixel p * (span - size) at the element's edge. */
function placement(i: number, { cols, rows }: Sheet) {
	const { size, gap } = PACK;
	const pitch = size + gap;
	const axis = (n: number, count: number) => {
		const span = count * pitch - gap;
		const pct = (x: number) => Number(x.toFixed(4));
		return {
			size: `${pct((span / size) * 100)}%`,
			position: `${span > size ? pct(((n * pitch) / (span - size)) * 100) : 0}%`,
		};
	};
	const x = axis(i % cols, cols);
	const y = axis(Math.floor(i / cols), rows);
	return { size: `${x.size} ${y.size}`, position: `${x.position} ${y.position}` };
}

/** How to draw a built-in icon: the custom properties `.site-icon` reads (styles/theme.css), and
 *  the extension's menu reads too, as plain strings so they can be posted to it. The dark ones come
 *  together or not at all. */
export interface SiteIconVars {
	"--si-img": string;
	"--si-size": string;
	"--si-pos": string;
	"--si-dark-img"?: string;
	"--si-dark-size"?: string;
	"--si-dark-pos"?: string;
}

export function siteIconVars(icon: BuiltinIcon): SiteIconVars {
	const main = placement(icon.at, PACK.sheets[0] ?? NO_SHEET);
	const vars: SiteIconVars = {
		"--si-img": `url("${sprite}")`,
		"--si-size": main.size,
		"--si-pos": main.position,
	};
	if (icon.dark === undefined) return vars;
	const dark = placement(icon.dark, PACK.sheets[1] ?? NO_SHEET);
	return {
		...vars,
		"--si-dark-img": `url("${darkSprite}")`,
		"--si-dark-size": dark.size,
		"--si-dark-pos": dark.position,
	};
}

/** {@link siteIconVars} as a React style. */
export function builtinIconStyle(icon: BuiltinIcon): CSSProperties {
	return siteIconVars(icon) as CSSProperties;
}

/** What the pack calls `key`: its display name ("Twitter"), else the domain itself. */
export function packName(key: string): string {
	return own(PACK.names, key) ? (PACK.names[key] as string) : key;
}

/** Pack keys whose domain or name contains `query`, those that start with it first, for picking
 *  an icon by hand. An empty query lists them all. */
export function searchPack(query: string, limit = Number.POSITIVE_INFINITY): string[] {
	const q = query.trim().toLowerCase();
	const starts = (key: string) => key.startsWith(q) || packName(key).toLowerCase().startsWith(q);
	return Object.keys(PACK.icons)
		.filter((key) => key.includes(q) || packName(key).toLowerCase().includes(q))
		.sort((a, b) => Number(starts(b)) - Number(starts(a)) || a.localeCompare(b))
		.slice(0, limit);
}
