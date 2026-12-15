// The bytes of a saved icon: which parts of a PNG or WebP it may have, and dropping the rest. See
// docs/entry-icons.md, "Handling images safely". Only the image's own parts are kept: no colour
// profile, metadata or animation, so the decoder sees as little as an icon needs.

import type { EntryIconType } from "./saved";

/** The side of a saved icon, in pixels: sharp at 32 px on a 2x screen. */
export const ICON_SIZE = 64;

/**
 * Whether `bytes` are a whole PNG or WebP of `type` with only an image's own parts, no bigger than
 * an icon. Checked before any saved image is drawn: the upload re-encodes, but anything that skips
 * it (developer tools in the extension, a newer build, the fetch) must not hand the browser's
 * image decoder more than an icon. Only the headers and lengths are read; a file built to exploit
 * a decoder bug while staying within them still gets through.
 */
export function iconBytesOk(type: EntryIconType, bytes: Uint8Array): boolean {
	const size = type === "image/png" ? pngSize(bytes) : webpSize(bytes);
	return !!size && size.width <= ICON_SIZE && size.height <= ICON_SIZE;
}

/** `bytes` with every part but the image's own dropped, or null when what's left isn't an icon
 *  `iconBytesOk` takes. The canvas adds parts: Chrome's WebP a colour profile, Firefox's PNG a
 *  private chunk, WebKit's PNG a colour space and EXIF. */
export function cleanIcon(type: EntryIconType, bytes: Uint8Array): Uint8Array | null {
	const clean = type === "image/png" ? cleanPng(bytes) : cleanWebp(bytes);
	return clean && iconBytesOk(type, clean) ? clean : null;
}

interface Size {
	width: number;
	height: number;
}

/** A part of the file: `at` is where its header starts, `data` where its content does, `end`
 *  where the next part starts. */
interface Chunk {
	type: string;
	at: number;
	data: number;
	length: number;
	end: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_END = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
const PNG_KEEP = new Set(["IHDR", "IDAT", "IEND"]);
/** Grey or truecolour, with or without alpha: not a palette, which needs a PLTE. */
const PNG_COLOURS = new Set([0, 2, 4, 6]);

function pngChunks(b: Uint8Array): Chunk[] | null {
	if (!startsWith(b, PNG_SIGNATURE, 0)) return null;
	const chunks: Chunk[] = [];
	for (let at = PNG_SIGNATURE.length; at < b.length; ) {
		const length = u32be(b, at);
		const end = at + 12 + length; // length, type, content, CRC
		if (end > b.length) return null;
		chunks.push({ type: ascii(b, at + 4, 4), at, data: at + 8, length, end });
		at = end;
	}
	return chunks;
}

/** A PNG's size, when it is a header, its image data and the end, with 8-bit samples, no palette
 *  and no interlacing. */
function pngSize(b: Uint8Array): Size | null {
	const chunks = pngChunks(b);
	if (!chunks || !/^IHDR( IDAT)+ IEND$/.test(chunks.map((c) => c.type).join(" "))) return null;
	const header = chunks[0];
	const end = chunks.at(-1);
	if (header?.length !== 13 || !end || !startsWith(b, PNG_END, end.at)) return null;
	const d = header.data;
	const [depth, colour, compression, filter, interlace] = [...b.subarray(d + 8, d + 13)];
	if (depth !== 8 || !PNG_COLOURS.has(colour ?? -1) || compression || filter || interlace) {
		return null;
	}
	return positive({ width: u32be(b, d), height: u32be(b, d + 4) });
}

function cleanPng(b: Uint8Array): Uint8Array | null {
	const chunks = pngChunks(b);
	if (!chunks) return null;
	const kept = chunks.filter((c) => PNG_KEEP.has(c.type)).map((c) => b.subarray(c.at, c.end));
	return concat([b.subarray(0, PNG_SIGNATURE.length), ...kept]);
}

/** The WebP layouts a still icon needs: lossy or lossless alone, or behind the extended header
 *  (VP8X) that lossy transparency needs. */
const WEBP_LAYOUTS = new Set(["VP8 ", "VP8L", "VP8X+VP8 ", "VP8X+ALPH+VP8 ", "VP8X+VP8L"]);
const WEBP_KEEP = new Set(["VP8X", "ALPH", "VP8 ", "VP8L"]);
/** VP8X's flags: transparency is the only one an icon may have (not a colour profile, EXIF, XMP
 *  or animation). */
const VP8X_ALPHA = 0x10;

function webpChunks(b: Uint8Array): Chunk[] | null {
	if (b.length < 12 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return null;
	if (u32le(b, 4) + 8 !== b.length) return null;
	const chunks: Chunk[] = [];
	for (let at = 12; at < b.length; ) {
		const length = u32le(b, at + 4);
		const end = at + 8 + length + (length & 1); // an odd length is padded
		if (end > b.length) return null;
		chunks.push({ type: ascii(b, at, 4), at, data: at + 8, length, end });
		at = end;
	}
	return chunks;
}

/** A WebP's size from its image data, which must match the extended header's when there is one. */
function webpSize(b: Uint8Array): Size | null {
	const chunks = webpChunks(b);
	if (!chunks || !WEBP_LAYOUTS.has(chunks.map((c) => c.type).join("+"))) return null;
	const image = chunks.at(-1);
	const size = !image ? null : image.type === "VP8L" ? vp8lSize(b, image) : vp8Size(b, image);
	const x = chunks[0];
	if (!size || !x || x === image) return size;
	if (x.length !== 10 || (b[x.data] ?? 0) & ~VP8X_ALPHA || u24le(b, x.data + 1)) return null;
	const canvas = { width: u24le(b, x.data + 4) + 1, height: u24le(b, x.data + 7) + 1 };
	return canvas.width === size.width && canvas.height === size.height ? size : null;
}

/** Lossy: a key frame's tag, its start code, then 14-bit sizes. */
function vp8Size(b: Uint8Array, c: Chunk): Size | null {
	const d = c.data;
	if (
		c.length < 10 ||
		(b[d] ?? 0) & 1 ||
		b[d + 3] !== 0x9d ||
		b[d + 4] !== 0x01 ||
		b[d + 5] !== 0x2a
	) {
		return null;
	}
	return positive({ width: u16le(b, d + 6) & 0x3fff, height: u16le(b, d + 8) & 0x3fff });
}

/** Lossless: a signature byte, then 14-bit sizes less one, a transparency bit and a version of 0. */
function vp8lSize(b: Uint8Array, c: Chunk): Size | null {
	const d = c.data;
	if (c.length < 5 || b[d] !== 0x2f) return null;
	const bits = u32le(b, d + 1);
	if (bits >>> 29) return null;
	return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
}

function cleanWebp(b: Uint8Array): Uint8Array | null {
	const chunks = webpChunks(b);
	if (!chunks) return null;
	const kept = chunks.filter((c) => WEBP_KEEP.has(c.type)).map((c) => b.slice(c.at, c.end));
	const x = kept.find((c) => ascii(c, 0, 4) === "VP8X");
	if (x) x[8] = (x[8] ?? 0) & VP8X_ALPHA; // the profile, EXIF and XMP it named are gone
	const body = concat(kept);
	const out = new Uint8Array(12 + body.length);
	out.set([...b.subarray(0, 4), 0, 0, 0, 0, ...b.subarray(8, 12)]);
	new DataView(out.buffer).setUint32(4, 4 + body.length, true);
	out.set(body, 12);
	return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

const positive = (s: Size): Size | null => (s.width > 0 && s.height > 0 ? s : null);
const startsWith = (b: Uint8Array, prefix: number[], at: number) =>
	prefix.every((x, i) => b[at + i] === x);
const ascii = (b: Uint8Array, at: number, n: number) =>
	String.fromCharCode(...b.subarray(at, at + n));
const u16le = (b: Uint8Array, at: number) => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, at: number) => u16le(b, at) | ((b[at + 2] ?? 0) << 16);
const u32le = (b: Uint8Array, at: number) => (u24le(b, at) | ((b[at + 3] ?? 0) << 24)) >>> 0;
const u32be = (b: Uint8Array, at: number) =>
	(((b[at] ?? 0) << 24) | ((b[at + 1] ?? 0) << 16) | ((b[at + 2] ?? 0) << 8) | (b[at + 3] ?? 0)) >>>
	0;
