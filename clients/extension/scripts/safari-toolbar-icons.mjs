import { crc32, deflateSync, inflateSync } from "node:zlib";

// Safari's toolbar marks, made from the 128 px mark at build time. Safari 27 draws an extension's
// toolbar icon in the accent colour, on every page the extension may read, when it counts the icon
// as grey; an icon in colour it draws as it is. It renders the icon at the size it asks for (19 pt,
// so the 38 px file on a Retina screen) and counts it as colour when at least 3% of the pixels with
// alpha 25 or more have two channels over 24 apart. So the mark is Safari's own button colour,
// black or white at 85%, and 5% of it, spread out, has 30 levels of blue put in or taken off: too
// little to see, enough to count. Measured by github.com/triglav-modular/Safari-WebMIDI
// (tools/make-icons.swift).

export const TOOLBAR_SIZES = [16, 19, 32, 38];
const OPACITY = 0.85;
const SHARE = 0.05;
const SHIFT = 30;

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paeth(a, b, c) {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** The pixels of an 8-bit, non-interlaced RGBA PNG, one row after another.
 * @param {Buffer} png @returns {{ width: number, height: number, pixels: Buffer }} */
export function decodeRgba(png) {
	if (!png.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG");
	let ihdr;
	const idat = [];
	for (let i = 8; i < png.length; ) {
		const length = png.readUInt32BE(i);
		const type = png.toString("latin1", i + 4, i + 8);
		const data = png.subarray(i + 8, i + 8 + length);
		if (type === "IHDR") ihdr = data;
		if (type === "IDAT") idat.push(data);
		i += 12 + length;
	}
	if (!ihdr) throw new Error("PNG without IHDR");
	const width = ihdr.readUInt32BE(0);
	const height = ihdr.readUInt32BE(4);
	if (ihdr[8] !== 8 || ihdr[9] !== 6 || ihdr[12] !== 0)
		throw new Error("only 8-bit, non-interlaced RGBA PNGs");

	const raw = inflateSync(Buffer.concat(idat));
	const stride = width * 4;
	const pixels = Buffer.alloc(stride * height);
	let prev = Buffer.alloc(stride);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)];
		const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
		const row = pixels.subarray(y * stride, (y + 1) * stride);
		for (let x = 0; x < stride; x++) {
			const left = x >= 4 ? row[x - 4] : 0;
			const up = prev[x];
			const upLeft = x >= 4 ? prev[x - 4] : 0;
			const base = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][filter];
			if (base === undefined) throw new Error(`unknown PNG filter ${filter}`);
			row[x] = (line[x] + base) & 0xff;
		}
		prev = row;
	}
	return { width, height, pixels };
}

function chunk(type, data) {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, "latin1");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
	return Buffer.concat([head, data, crc]);
}

/** @param {number} size @param {Buffer} pixels square RGBA @returns {Buffer} */
function encodeRgba(size, pixels) {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const stride = size * 4;
	const rows = Buffer.alloc((stride + 1) * size);
	for (let y = 0; y < size; y++) pixels.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
	return Buffer.concat([
		SIGNATURE,
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** The source's alpha at `size`, each pixel the area-weighted mean of what it covers. */
function alphaAt(src, size) {
	const scale = src.width / size;
	const alpha = new Float64Array(size * size);
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			let sum = 0;
			for (let sy = Math.floor(y * scale); sy < Math.ceil((y + 1) * scale); sy++) {
				const hy = Math.min(sy + 1, (y + 1) * scale) - Math.max(sy, y * scale);
				for (let sx = Math.floor(x * scale); sx < Math.ceil((x + 1) * scale); sx++) {
					const wx = Math.min(sx + 1, (x + 1) * scale) - Math.max(sx, x * scale);
					sum += src.pixels[(sy * src.width + sx) * 4 + 3] * wx * hy;
				}
			}
			alpha[y * size + x] = sum / (scale * scale);
		}
	}
	return alpha;
}

/** Spread evenly and without a pattern: by a hash of the position. */
function hash(x, y) {
	let v = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663)) >>> 0;
	v ^= v >>> 13;
	v = Math.imul(v, 0x5bd1e995) >>> 0;
	v ^= v >>> 15;
	return v >>> 0;
}

/** The toolbar mark at `size`, white for a dark scheme or black for a light one.
 * @param {Buffer} sourcePng the mark, square, larger than `size` @param {number} size
 * @param {boolean} white @returns {Buffer} */
export function toolbarMark(sourcePng, size, white) {
	const alpha = alphaAt(decodeRgba(sourcePng), size);
	const ink = white ? 255 : 0;
	const pixels = Buffer.alloc(size * size * 4);
	let visible = 0;
	const solid = [];
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const i = (y * size + x) * 4;
			const a = Math.round(alpha[y * size + x] * OPACITY);
			pixels.fill(ink, i, i + 3);
			pixels[i + 3] = a;
			if (a >= 25) visible++;
			if (a >= 200) solid.push([x, y]);
		}
	}
	const n = Math.ceil(visible * SHARE);
	if (solid.length < n) throw new Error(`too few solid pixels to tint at ${size} px`);
	solid.sort((p, q) => hash(...p) - hash(...q));
	for (const [x, y] of solid.slice(0, n)) {
		const i = (y * size + x) * 4;
		// SHIFT levels once Safari premultiplies by alpha.
		const shift = Math.round((SHIFT * 255) / pixels[i + 3]);
		pixels[i + 2] = white ? 255 - shift : shift;
	}
	return encodeRgba(size, pixels);
}
