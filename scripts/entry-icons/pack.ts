#!/usr/bin/env node
// Build the built-in icon pack (docs/entry-icons.md) from icons/ into
// packages/core/src/entry-icons/pack/. Offline: run fetch.ts first for anything missing.
//
//   node scripts/entry-icons/pack.ts [--preview out.png]
//
// Every icon is checked against the light and the dark theme. One that barely shows on dark gets
// its icons-dark/ file if there is one, or is turned white when it's a one-colour shape on a
// clear background. Anything still invisible on either theme, or empty, is left out of the pack
// and listed, so a letter tile shows until someone picks a better file.

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { parse } from "tldts";
import {
	ICONS,
	ICONS_DARK,
	OVERRIDES,
	type Overrides,
	PACK_OUT,
	readJson,
	readSites,
	SIZE,
} from "./common.ts";

const LIGHT_BG = [255, 255, 255] as const;
const DARK_BG = [0x1b, 0x1b, 0x1f] as const;
/** A pixel counts as showing when it reaches this contrast with the page. */
const MIN_RATIO = 1.5;
/** An icon shows when at least this share of its pixels do. The ones that vanish score near 0. */
const MIN_SHOWING = 0.05;
const COLS = 25;
/** Clear pixels between tiles, so a tile drawn at a scale doesn't pick up its neighbour's edge. */
const GAP = 2;
const QUALITY = 70;

type Rgb = readonly [number, number, number];

const linear = (c: number) => {
	const s = c / 255;
	return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]: Rgb) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const contrast = (a: Rgb, b: Rgb) => {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
	return (hi + 0.05) / (lo + 0.05);
};

/** How much of the icon shows on `bg`, how much of it is clear, and how much of it is grey. */
function measure(px: Buffer, bg: Rgb) {
	let ink = 0;
	let showing = 0;
	let clear = 0;
	let solid = 0;
	let grey = 0;
	for (let i = 0; i < px.length; i += 4) {
		const a = (px[i + 3] as number) / 255;
		if (a < 0.1) {
			clear++;
			continue;
		}
		ink++;
		const rgb = [0, 1, 2].map((k) => (px[i + k] as number) * a + (bg[k] as number) * (1 - a));
		if (contrast(rgb as unknown as Rgb, bg) >= MIN_RATIO) showing++;
		if (a > 0.5) {
			solid++;
			const c = [px[i], px[i + 1], px[i + 2]] as number[];
			if (Math.max(...c) - Math.min(...c) <= 40) grey++;
		}
	}
	const total = px.length / 4;
	return {
		showing: ink ? showing / ink : 0,
		clear: clear / total,
		grey: solid ? grey / solid : 0,
	};
}

async function tile(file: string): Promise<Buffer> {
	return sharp(file)
		.resize(SIZE, SIZE, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
		.ensureAlpha()
		.raw()
		.toBuffer();
}

const rawPng = (px: Buffer) =>
	sharp(px, { raw: { width: SIZE, height: SIZE, channels: 4 } })
		.png()
		.toBuffer();

/** A pack key must name a site, never a public suffix (including private ones like github.io),
 *  or every site under that suffix would show its icon. */
function keyProblem(key: string): string | null {
	if (key !== key.toLowerCase() || !/^[a-z0-9.-]+$/.test(key)) return "not a lowercase hostname";
	const { domain } = parse(key, { allowPrivateDomains: true });
	if (!domain || !(key === domain || key.endsWith(`.${domain}`))) return "is a public suffix";
	return null;
}

async function sheet(tiles: Buffer[]): Promise<{ webp: Buffer; cols: number; rows: number }> {
	const cols = Math.min(COLS, tiles.length);
	const rows = Math.ceil(tiles.length / cols);
	const inputs = await Promise.all(tiles.map(rawPng));
	const webp = await sharp({
		create: {
			width: cols * (SIZE + GAP) - GAP,
			height: rows * (SIZE + GAP) - GAP,
			channels: 4,
			background: { r: 0, g: 0, b: 0, alpha: 0 },
		},
	})
		.composite(
			inputs.map((input, i) => ({
				input,
				left: (i % cols) * (SIZE + GAP),
				top: Math.floor(i / cols) * (SIZE + GAP),
			})),
		)
		.webp({ quality: QUALITY, alphaQuality: QUALITY, effort: 6 })
		.toBuffer();
	return { webp, cols, rows };
}

const sites = readSites();
const overrides = readJson<Overrides>(OVERRIDES, { names: {}, aliases: {} });
const problems: string[] = [];
const left: string[] = [];

for (const file of readdirSync(ICONS)) {
	const domain = file.replace(/\.png$/, "");
	if (!sites.includes(domain)) problems.push(`icons/${file} isn't in sites.txt`);
}
for (const key of [...sites, ...Object.keys(overrides.aliases)]) {
	const problem = keyProblem(key);
	if (problem) problems.push(`${key} ${problem}`);
}
for (const [from, to] of Object.entries(overrides.aliases)) {
	if (!sites.includes(to)) problems.push(`alias ${from} points at ${to}, which isn't in sites.txt`);
}
if (problems.length) {
	console.error(problems.join("\n"));
	process.exit(1);
}

const main: Buffer[] = [];
const dark: Buffer[] = [];
const icons: Record<string, [number] | [number, number]> = {};
let autoWhite = 0;

for (const domain of [...sites].sort()) {
	const file = join(ICONS, `${domain}.png`);
	if (!existsSync(file)) continue;
	const px = await tile(file);
	const onLight = measure(px, LIGHT_BG);
	const onDark = measure(px, DARK_BG);
	if (onLight.clear > 0.95) {
		left.push(`${domain}: empty`);
		continue;
	}
	if (onLight.showing < MIN_SHOWING) {
		left.push(`${domain}: barely shows on light`);
		continue;
	}
	let darkPx: Buffer | null = null;
	const darkFile = join(ICONS_DARK, `${domain}.png`);
	if (existsSync(darkFile)) {
		darkPx = await tile(darkFile);
	} else if (onDark.showing < MIN_SHOWING) {
		if (onDark.grey < 0.95 || onDark.clear < 0.15) {
			left.push(`${domain}: barely shows on dark, needs icons-dark/${domain}.png`);
			continue;
		}
		darkPx = Buffer.from(px);
		for (let i = 0; i < darkPx.length; i += 4) darkPx.fill(0xee, i, i + 3);
		autoWhite++;
	}
	main.push(px);
	if (darkPx) {
		dark.push(darkPx);
		icons[domain] = [main.length - 1, dark.length - 1];
	} else {
		icons[domain] = [main.length - 1];
	}
}

const mainSheet = await sheet(main);
const darkSheet = dark.length ? await sheet(dark) : null;
mkdirSync(PACK_OUT, { recursive: true });
writeFileSync(join(PACK_OUT, "sprite.webp"), mainSheet.webp);
writeFileSync(join(PACK_OUT, "sprite-dark.webp"), darkSheet?.webp ?? Buffer.alloc(0));
const aliases = Object.fromEntries(Object.entries(overrides.aliases).filter(([, to]) => icons[to]));
const names = Object.fromEntries(Object.entries(overrides.names).filter(([key]) => icons[key]));
const index = {
	size: SIZE,
	gap: GAP,
	sheets: [
		{ cols: mainSheet.cols, rows: mainSheet.rows },
		{ cols: darkSheet?.cols ?? 0, rows: darkSheet?.rows ?? 0 },
	],
	icons,
	names,
	aliases,
};
writeFileSync(join(PACK_OUT, "index.json"), `${JSON.stringify(index)}\n`);

const preview = process.argv.indexOf("--preview");
if (preview > 0 && process.argv[preview + 1]) {
	const domains = Object.keys(icons);
	const T = 32;
	const gap = 8;
	const per = 24;
	const w = per * (T + gap) + gap;
	const h = Math.ceil(domains.length / per) * (T + gap) + gap;
	const panel = async (bg: Rgb, useDark: boolean) =>
		sharp({
			create: {
				width: w,
				height: h,
				channels: 4,
				background: { r: bg[0], g: bg[1], b: bg[2], alpha: 1 },
			},
		})
			.composite(
				await Promise.all(
					domains.map(async (domain, i) => {
						const [at, darkAt] = icons[domain] as [number, number?];
						const px =
							useDark && darkAt !== undefined ? (dark[darkAt] as Buffer) : (main[at] as Buffer);
						return {
							input: await sharp(await rawPng(px))
								.resize(T, T)
								.toBuffer(),
							left: gap + (i % per) * (T + gap),
							top: gap + Math.floor(i / per) * (T + gap),
						};
					}),
				),
			)
			.png()
			.toBuffer();
	await sharp({ create: { width: w, height: h * 2, channels: 4, background: "#888" } })
		.composite([
			{ input: await panel(LIGHT_BG, false), left: 0, top: 0 },
			{ input: await panel(DARK_BG, true), left: 0, top: h },
		])
		.png()
		.toFile(process.argv[preview + 1] as string);
}

const kb = (b: Buffer | undefined) => `${Math.round((b?.length ?? 0) / 1024)} KB`;
console.log(
	`${main.length} icons (${dark.length} with a dark version, ${autoWhite} made white). ` +
		`sprite.webp ${kb(mainSheet.webp)}, sprite-dark.webp ${kb(darkSheet?.webp)}.`,
);
if (left.length) console.log(`Left out, so they show the letter tile:\n  ${left.join("\n  ")}`);
