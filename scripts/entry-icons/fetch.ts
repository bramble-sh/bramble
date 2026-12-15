#!/usr/bin/env node
// Fetch icons for the built-in pack (docs/entry-icons.md) into icons/<domain>.png.
//
//   node scripts/entry-icons/fetch.ts                 sites in sites.txt with no icon yet, except
//                                                     those in hand-pick.txt
//   node scripts/entry-icons/fetch.ts github.com ...  these sites, replacing their icons
//
// Each site's own page is read for <link rel="icon"> and apple-touch-icon, its manifest.json,
// then /apple-touch-icon.png and /favicon.ico. The largest usable image wins. Anything under
// 32 px is left out: upscaled it looks worse than the letter tile. Sites that block scripts get
// a hand-picked file instead (README.md). Needs network; building the app never does.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { ICONS, readHandPick, readJson, readSites, SIZE, SOURCES, type Sources } from "./common.ts";

const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const MAX_BYTES = 2_000_000;
const MIN_PX = 32;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface Candidate {
	url: string;
	score: number;
}

async function get(url: string): Promise<{ buf: Buffer; url: string; type: string } | null> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 15_000);
	try {
		const res = await fetch(url, {
			headers: { "user-agent": UA, accept: "*/*" },
			redirect: "follow",
			signal: ctrl.signal,
		});
		if (!res.ok) return null;
		const buf = Buffer.from(await res.arrayBuffer());
		if (buf.length > MAX_BYTES) return null;
		return { buf, url: res.url, type: res.headers.get("content-type") ?? "" };
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

function attr(tag: string, name: string): string | null {
	const m = tag.match(new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
	return m ? (m[2] ?? m[3] ?? m[4] ?? null) : null;
}

function resolveUrl(href: string, base: string): string | null {
	try {
		return new URL(href.replace(/&amp;/g, "&"), base).href;
	} catch {
		return null;
	}
}

const largestSize = (sizes: string) =>
	Math.max(0, ...sizes.split(/\s+/).map((s) => Number.parseInt(s, 10) || 0));

function linkIcons(page: string, base: string): Candidate[] {
	const out: Candidate[] = [];
	for (const tag of page.match(/<link\b[^>]*>/gi) ?? []) {
		const rel = (attr(tag, "rel") ?? "").toLowerCase();
		if (!/\bicon\b|apple-touch-icon/.test(rel) || /mask-icon/.test(rel)) continue;
		const url = resolveUrl(attr(tag, "href") ?? "", base);
		if (!url) continue;
		const px = largestSize(attr(tag, "sizes") ?? "");
		const svg = /\.svg(\?|$)/i.test(url) || /svg/i.test(attr(tag, "type") ?? "");
		let score = Math.min(px, 512);
		if (rel.includes("apple-touch-icon")) score = Math.max(score, 180);
		if (svg) score = 1000;
		out.push({ url, score });
	}
	return out;
}

async function manifestIcons(page: string, base: string): Promise<Candidate[]> {
	const tag = (page.match(/<link\b[^>]*>/gi) ?? []).find((t) =>
		/\bmanifest\b/i.test(attr(t, "rel") ?? ""),
	);
	const url = tag ? resolveUrl(attr(tag, "href") ?? "", base) : null;
	const res = url ? await get(url) : null;
	if (!url || !res) return [];
	try {
		const icons = (JSON.parse(res.buf.toString("utf8")).icons ?? []) as {
			src?: string;
			sizes?: string;
			purpose?: string;
		}[];
		return icons
			.filter((i) => i.src && !/maskable|monochrome/.test(i.purpose ?? ""))
			.flatMap((i) => {
				const src = resolveUrl(i.src as string, url);
				return src ? [{ url: src, score: Math.min(largestSize(String(i.sizes ?? "")), 512) }] : [];
			});
	} catch {
		return [];
	}
}

/** The biggest image in an .ico: a PNG entry as is, a bitmap entry as its DIB bytes. */
function icoLargest(buf: Buffer): Buffer | null {
	if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return null;
	let best: { w: number; bpp: number; size: number; off: number } | null = null;
	for (let i = 0; i < buf.readUInt16LE(4); i++) {
		const o = 6 + i * 16;
		if (o + 16 > buf.length) break;
		const w = buf[o] || 256;
		const bpp = buf.readUInt16LE(o + 6);
		const size = buf.readUInt32LE(o + 8);
		const off = buf.readUInt32LE(o + 12);
		if (off + size > buf.length) continue;
		if (!best || w > best.w || (w === best.w && bpp > best.bpp)) best = { w, bpp, size, off };
	}
	return best ? buf.subarray(best.off, best.off + best.size) : null;
}

/** A bitmap .ico frame (DIB header, colour bitmap, 1-bit mask) as an image. sharp can't read
 *  these, and old 16-colour favicons keep their transparency only in the mask. */
function dibToImage(d: Buffer): sharp.Sharp | null {
	const headerSize = d.readUInt32LE(0);
	const w = d.readInt32LE(4);
	const h = Math.abs(d.readInt32LE(8)) / 2;
	const bpp = d.readUInt16LE(14);
	const used = d.readUInt32LE(32);
	if (![1, 4, 8, 24, 32].includes(bpp) || w <= 0 || h <= 0 || w > 512) return null;
	const pal = headerSize;
	const xor = pal + (bpp <= 8 ? used || 1 << bpp : 0) * 4;
	const xorStride = Math.ceil((w * bpp) / 32) * 4;
	const and = xor + xorStride * h;
	const andStride = Math.ceil(w / 32) * 4;
	if (and + andStride * h > d.length) return null;
	const out = Buffer.alloc(w * h * 4);
	let anyAlpha = false;
	for (let y = 0; y < h; y++) {
		const row = xor + (h - 1 - y) * xorStride;
		for (let x = 0; x < w; x++) {
			let p: number;
			let a = 255;
			if (bpp >= 24) {
				p = row + x * (bpp / 8);
				if (bpp === 32) {
					a = d[p + 3] as number;
					if (a) anyAlpha = true;
				}
			} else {
				const bit = x * bpp;
				const idx = ((d[row + (bit >> 3)] as number) >> (8 - bpp - (bit & 7))) & ((1 << bpp) - 1);
				p = pal + idx * 4;
			}
			const o = (y * w + x) * 4;
			out[o] = d[p + 2] as number;
			out[o + 1] = d[p + 1] as number;
			out[o + 2] = d[p] as number;
			out[o + 3] = a;
		}
	}
	if (bpp !== 32 || !anyAlpha) {
		for (let y = 0; y < h; y++) {
			const row = and + (h - 1 - y) * andStride;
			for (let x = 0; x < w; x++) {
				const masked = ((d[row + (x >> 3)] as number) >> (7 - (x & 7))) & 1;
				out[(y * w + x) * 4 + 3] = masked ? 0 : 255;
			}
		}
	}
	return sharp(out, { raw: { width: w, height: h, channels: 4 } });
}

async function decode(buf: Buffer): Promise<{ png: Buffer; px: number } | null> {
	const frame = icoLargest(buf);
	try {
		if (frame && !frame.subarray(0, 8).equals(PNG_SIG)) {
			const img = dibToImage(frame);
			if (!img) return null;
			const png = await img.png().toBuffer();
			return { png, px: (await sharp(png).metadata()).width ?? 0 };
		}
		const source = frame ?? buf;
		const meta = await sharp(source).metadata();
		// A vector icon has no real size: rendered large, it is always sharp enough.
		const px = meta.format === "svg" ? 1024 : (meta.width ?? 0);
		return { png: await sharp(source, { density: 384 }).png().toBuffer(), px };
	} catch {
		return null;
	}
}

async function fetchIcon(domain: string): Promise<{ url: string; px: number } | string> {
	const home = await get(`https://${domain}/`);
	const page = home && /html/i.test(home.type) ? home.buf.toString("utf8") : "";
	const base = home?.url ?? `https://${domain}/`;
	const tried = [
		...[...linkIcons(page, base), ...(await manifestIcons(page, base))].sort(
			(a, b) => b.score - a.score,
		),
		{ url: new URL("/apple-touch-icon.png", base).href, score: 180 },
		{ url: new URL("/favicon.ico", base).href, score: 16 },
	];
	let best: { url: string; png: Buffer; px: number } | null = null;
	for (const { url } of tried) {
		const res = await get(url);
		const image = res && (await decode(res.buf));
		if (!image || image.px === 0) continue;
		if (!best || image.px > best.px) best = { url, ...image };
		if (image.px >= SIZE) break;
	}
	if (!best) return home ? "no usable icon" : "page didn't load (blocked?)";
	if (best.px < MIN_PX) return `only ${best.px}px`;
	const png = await sharp(best.png)
		.resize(SIZE, SIZE, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
		.png()
		.toBuffer();
	writeFileSync(join(ICONS, `${domain}.png`), png);
	return { url: best.url, px: best.px };
}

const sites = readSites();
const asked = process.argv.slice(2);
const unknown = asked.filter((d) => !sites.includes(d));
if (unknown.length) {
	console.error(`Not in sites.txt: ${unknown.join(", ")}`);
	process.exit(1);
}
const handPick = readHandPick();
const todo = asked.length
	? asked
	: sites.filter((d) => !handPick.has(d) && !existsSync(join(ICONS, `${d}.png`)));
mkdirSync(ICONS, { recursive: true });
const sources = readJson<Sources>(SOURCES, {});
const failed: string[] = [];

let next = 0;
await Promise.all(
	Array.from({ length: 8 }, async () => {
		while (next < todo.length) {
			const domain = todo[next++] as string;
			const result = await fetchIcon(domain).catch((e: unknown) => String(e));
			if (typeof result === "string") {
				failed.push(`${domain} (${result})`);
				console.log(`skip ${domain}: ${result}`);
			} else {
				sources[domain] = result;
				console.log(`ok   ${domain} ${result.px}px ${result.url}`);
			}
		}
	}),
);

const sorted = Object.fromEntries(Object.entries(sources).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(SOURCES, `${JSON.stringify(sorted, null, "\t")}\n`);
console.log(`\n${todo.length - failed.length}/${todo.length} fetched.`);
if (failed.length) console.log(`Need a hand-picked icon (README.md):\n  ${failed.join("\n  ")}`);
