// Paths and the site list shared by fetch.ts and pack.ts. See docs/entry-icons.md.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const ICONS = join(HERE, "icons");
export const ICONS_DARK = join(HERE, "icons-dark");
export const SOURCES = join(HERE, "sources.json");
export const OVERRIDES = join(HERE, "overrides.json");
export const PACK_OUT = join(HERE, "../../packages/core/src/entry-icons/pack");

/** Tile size in the pack, in pixels. Shown at 32 CSS px, so sharp on 2x screens. */
export const SIZE = 64;

/** Where each icon came from: the URL it was fetched from and that image's width. */
export type Sources = Record<string, { url: string; px: number }>;

export interface Overrides {
	/** Display names for the built-in icon picker, where the domain isn't one. */
	names: Record<string, string>;
	/** Another domain that shows an icon, e.g. x.com shows twitter.com's. */
	aliases: Record<string, string>;
}

export function readSites(): string[] {
	return readFileSync(join(HERE, "sites.txt"), "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"));
}

/** Sites whose fetched icon was wrong: fetch.ts skips them unless named, hand-pick.txt says why. */
export function readHandPick(): Set<string> {
	return new Set(
		readFileSync(join(HERE, "hand-pick.txt"), "utf8")
			.split("\n")
			.map((line) => line.trim().split(/\s+/)[0] ?? "")
			.filter((domain) => domain && !domain.startsWith("#")),
	);
}

export function readJson<T>(path: string, fallback: T): T {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return fallback;
	}
}
