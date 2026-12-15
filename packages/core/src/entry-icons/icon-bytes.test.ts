import { describe, expect, it } from "vitest";
import { base64ToBytes } from "../util/bytes";
import canvasIcons from "./canvas-icons.fixture.json";
import { cleanIcon, iconBytesOk } from "./icon-bytes";
import type { EntryIconType } from "./saved";

// Captured from Chromium, Firefox and WebKit drawing an icon as encodeIcon does: WebP (lossy, with
// transparency, lossless) and PNG at the sizes it falls back to. WebKit can't write WebP.
type Name = keyof typeof canvasIcons;
const raw = (name: Name) => base64ToBytes(canvasIcons[name].data);
const typeOf = (name: Name) => canvasIcons[name].type as EntryIconType;
const clean = (name: Name) => {
	const bytes = cleanIcon(typeOf(name), raw(name));
	if (!bytes) throw new Error(`${name} didn't clean`);
	return bytes;
};

const ascii = (b: Uint8Array, at: number, n: number) =>
	String.fromCharCode(...b.subarray(at, at + n));
const u32be = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset).getUint32(at);
const u32le = (b: Uint8Array, at: number) =>
	new DataView(b.buffer, b.byteOffset).getUint32(at, true);

/** The parts of a PNG or WebP, in order. */
function parts(type: EntryIconType, b: Uint8Array): string[] {
	const out: string[] = [];
	if (type === "image/png") {
		for (let at = 8; at < b.length; at += 12 + u32be(b, at)) out.push(ascii(b, at + 4, 4));
	} else {
		for (let at = 12; at < b.length; ) {
			const length = u32le(b, at + 4);
			out.push(ascii(b, at, 4));
			at += 8 + length + (length & 1);
		}
	}
	return out;
}

/** `webp` with a chunk added after its first one, its RIFF length fixed. */
function withWebpChunk(webp: Uint8Array, type: string, content: number[]): Uint8Array {
	const first = 20 + u32le(webp, 16);
	const chunk = [...type].map((c) => c.charCodeAt(0)).concat([content.length, 0, 0, 0], content);
	const out = new Uint8Array([...webp.subarray(0, first), ...chunk, ...webp.subarray(first)]);
	new DataView(out.buffer).setUint32(4, out.length - 8, true);
	return out;
}

describe("cleanIcon", () => {
	it("keeps every icon the browsers' canvases write, and only its image", () => {
		for (const name of Object.keys(canvasIcons) as Name[]) {
			const bytes = clean(name);
			expect(iconBytesOk(typeOf(name), bytes), name).toBe(true);
			expect(bytes.length, name).toBeLessThanOrEqual(raw(name).length);
		}
	});

	it("drops Chrome's colour profile from a WebP and the flag that named it", () => {
		for (const name of ["chromium-webp-opaque", "chromium-webp-clear"] as const) {
			expect(parts("image/webp", raw(name))).toContain("ICCP");
			expect(parts("image/webp", clean(name))).not.toContain("ICCP");
			expect(clean(name)[20], name).toBe(name.endsWith("clear") ? 0x10 : 0);
		}
		expect(parts("image/webp", clean("chromium-webp-clear"))).toEqual(["VP8X", "ALPH", "VP8 "]);
		expect(parts("image/webp", clean("chromium-webp-lossless-48x40"))).toEqual(["VP8X", "VP8L"]);
		// What it saves goes to quality: the profile is a third of a 64 px icon.
		expect(raw("chromium-webp-opaque").length - clean("chromium-webp-opaque").length).toBe(464);
	});

	it("drops what Firefox and WebKit add to a PNG", () => {
		expect(parts("image/png", raw("firefox-png-clear-64"))).toContain("deBG");
		expect(parts("image/png", raw("webkit-png-clear-64"))).toEqual(
			expect.arrayContaining(["sRGB", "eXIf"]),
		);
		for (const name of ["firefox-png-clear-64", "webkit-png-clear-64"] as const) {
			expect(parts("image/png", clean(name)), name).toEqual(["IHDR", "IDAT", "IEND"]);
		}
	});

	it("leaves an icon that has nothing to drop as it was", () => {
		expect(clean("firefox-webp-opaque")).toEqual(raw("firefox-webp-opaque"));
		expect(clean("chromium-png-opaque-64")).toEqual(raw("chromium-png-opaque-64"));
	});

	it("gives nothing for what can't become an icon", () => {
		expect(cleanIcon("image/png", new Uint8Array())).toBeNull();
		expect(cleanIcon("image/webp", new TextEncoder().encode("RIFF....WEBPVP8 "))).toBeNull();
		const paletted = clean("chromium-png-opaque-32");
		paletted[25] = 3; // colour type 3 needs a PLTE, which isn't kept
		expect(cleanIcon("image/png", paletted)).toBeNull();
	});
});

describe("iconBytesOk", () => {
	it("refuses parts beyond the image's own", () => {
		for (const name of [
			"chromium-webp-opaque",
			"chromium-webp-lossless-48x40",
			"firefox-png-opaque-32",
			"webkit-png-opaque-32",
		] as const) {
			expect(iconBytesOk(typeOf(name), raw(name)), name).toBe(false);
		}
		const webp = clean("firefox-webp-clear");
		expect(iconBytesOk("image/webp", withWebpChunk(webp, "EXIF", [0, 0]))).toBe(false);
		expect(iconBytesOk("image/webp", withWebpChunk(webp, "ANIM", [0, 0, 0, 0, 0, 0]))).toBe(false);
	});

	it("refuses an extended WebP that claims a profile, metadata or animation", () => {
		for (const flag of [0x20, 0x08, 0x04, 0x02, 0x01, 0x80]) {
			const webp = clean("chromium-webp-clear");
			expect(iconBytesOk("image/webp", webp)).toBe(true);
			webp[20] = (webp[20] ?? 0) | flag;
			expect(iconBytesOk("image/webp", webp), flag.toString(16)).toBe(false);
		}
	});

	it("refuses an image bigger than an icon", () => {
		const png = clean("chromium-png-opaque-64");
		png[19] = 65; // IHDR width 65
		expect(iconBytesOk("image/png", png)).toBe(false);
		const lossy = clean("firefox-webp-opaque");
		lossy[26] = 65; // VP8 frame width 65
		expect(iconBytesOk("image/webp", lossy)).toBe(false);
	});

	it("refuses an extended WebP whose header and image disagree on the size", () => {
		const webp = clean("chromium-webp-clear");
		webp[24] = 31; // VP8X canvas width 32, the image still 64
		expect(iconBytesOk("image/webp", webp)).toBe(false);
		const big = clean("chromium-webp-clear");
		big[24] = 64; // VP8X canvas width 65
		expect(iconBytesOk("image/webp", big)).toBe(false);
	});

	it("refuses a PNG that isn't plain 8-bit and not interlaced", () => {
		for (const [at, value] of [
			[24, 16], // 16-bit samples
			[25, 3], // a palette
			[25, 1], // no such colour type
			[28, 1], // interlaced
		] as const) {
			const png = clean("chromium-png-clear-32");
			expect(iconBytesOk("image/png", png)).toBe(true);
			png[at] = value;
			expect(iconBytesOk("image/png", png), `${at}=${value}`).toBe(false);
		}
	});

	it("refuses one labelled as the other kind", () => {
		expect(iconBytesOk("image/webp", clean("chromium-png-opaque-32"))).toBe(false);
		expect(iconBytesOk("image/png", clean("firefox-webp-opaque"))).toBe(false);
	});

	it("refuses one cut short or with more after its end", () => {
		for (const name of ["chromium-png-clear-32", "firefox-webp-clear"] as const) {
			const whole = clean(name);
			const type = typeOf(name);
			expect(iconBytesOk(type, whole.subarray(0, whole.length - 1)), name).toBe(false);
			expect(iconBytesOk(type, new Uint8Array([...whole, 0, 0])), name).toBe(false);
		}
	});

	it("reads a lossless WebP's own header", () => {
		// No browser canvas writes a bare VP8L here, so the header is built by hand.
		const vp8l = (width: number, height: number) => {
			const bits = (width - 1) | ((height - 1) << 14);
			const body = [0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >> 24) & 255];
			const chunk = [..."VP8L"]
				.map((c) => c.charCodeAt(0))
				.concat([12, 0, 0, 0], body, Array(7).fill(0));
			const size = 4 + chunk.length;
			return new Uint8Array([
				...[..."RIFF"].map((c) => c.charCodeAt(0)),
				size & 255,
				size >> 8,
				0,
				0,
				...[..."WEBP"].map((c) => c.charCodeAt(0)),
				...chunk,
			]);
		};
		expect(iconBytesOk("image/webp", vp8l(64, 48))).toBe(true);
		expect(iconBytesOk("image/webp", vp8l(65, 48))).toBe(false);
		const bad = vp8l(32, 32);
		bad[20] = 0; // no signature byte
		expect(iconBytesOk("image/webp", bad)).toBe(false);
		const later = vp8l(32, 32);
		later[24] = (later[24] ?? 0) | 0x20; // a format version that isn't 0
		expect(iconBytesOk("image/webp", later)).toBe(false);
	});

	it("refuses anything else", () => {
		expect(iconBytesOk("image/png", new Uint8Array())).toBe(false);
		expect(iconBytesOk("image/webp", new TextEncoder().encode("<svg onload=alert(1)>"))).toBe(
			false,
		);
	});
});
