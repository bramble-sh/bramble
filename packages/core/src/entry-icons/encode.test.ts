import { describe, expect, it, vi } from "vitest";
import { base64ToBytes } from "../util/bytes";
import canvasIcons from "./canvas-icons.fixture.json";
import {
	type DrawIcon,
	encodeIcon,
	fitIcon,
	ICON_UPLOAD_MAX_BYTES,
	IconUploadError,
} from "./encode";
import { ICON_MAX_BYTES } from "./saved";

const blob = (type: string, size: number) => new Blob([new Uint8Array(size)], { type });
const canvas = (name: keyof typeof canvasIcons) =>
	new Blob([new Uint8Array(base64ToBytes(canvasIcons[name].data))], {
		type: canvasIcons[name].type,
	});

/** A real canvas icon made `extra` bytes longer inside its image data, so it is still well formed. */
function padded(name: "chromium-webp-opaque" | "chromium-png-opaque-64", extra: number): Blob {
	const b = base64ToBytes(canvasIcons[name].data);
	const view = (a: Uint8Array) => new DataView(a.buffer);
	if (name === "chromium-webp-opaque") {
		// Its last chunk is the image (VP8): lengthen it and the RIFF.
		const out = new Uint8Array([...b, ...new Uint8Array(extra)]);
		view(out).setUint32(4, out.length - 8, true);
		const vp8 = findWebpChunk(out, "VP8 ");
		view(out).setUint32(vp8 + 4, view(out).getUint32(vp8 + 4, true) + extra, true);
		return new Blob([out], { type: "image/webp" });
	}
	// Another IDAT before the IEND.
	const idat = [0, 0, extra >> 8, extra & 255, ...[..."IDAT"].map((c) => c.charCodeAt(0))];
	const out = new Uint8Array([
		...b.subarray(0, -12),
		...idat,
		...new Uint8Array(extra + 4),
		...b.subarray(-12),
	]);
	return new Blob([out], { type: "image/png" });
}

function findWebpChunk(b: Uint8Array, type: string): number {
	for (let at = 12; at < b.length; ) {
		if (String.fromCharCode(...b.subarray(at, at + 4)) === type) return at;
		const length = new DataView(b.buffer).getUint32(at + 4, true);
		at += 8 + length + (length & 1);
	}
	throw new Error(`no ${type}`);
}

/** The bytes as text, to look for a part's name. */
const text = (fitted: { bytes: Uint8Array }) => new TextDecoder("latin1").decode(fitted.bytes);

describe("fitIcon", () => {
	it("keeps the best WebP that fits", async () => {
		const draw = vi.fn<DrawIcon>(async (_type, quality) =>
			quality > 0.75
				? padded("chromium-webp-opaque", ICON_MAX_BYTES)
				: canvas("chromium-webp-opaque"),
		);
		const fitted = await fitIcon(draw);
		expect(fitted.type).toBe("image/webp");
		expect(draw.mock.calls.map(([, quality]) => quality)).toEqual([0.9, 0.8, 0.7]);
	});

	it("keeps only the image's own parts, and measures what's left", async () => {
		// Too big as the canvas wrote it, small enough once Chrome's colour profile is gone.
		const draw = vi.fn<DrawIcon>(async () =>
			padded("chromium-webp-opaque", ICON_MAX_BYTES - 1486 + 2),
		);
		const fitted = await fitIcon(draw);
		expect(fitted.bytes.length).toBeLessThanOrEqual(ICON_MAX_BYTES);
		expect(text(fitted)).not.toContain("ICCP");
		expect(draw).toHaveBeenCalledTimes(1);
	});

	it("falls back to a smaller PNG where the browser can't write WebP", async () => {
		// WebKit hands back a PNG for a WebP it can't write, with a colour space and EXIF in it.
		const draw = vi.fn<DrawIcon>(async (_type, _quality, side) =>
			side > 48 ? padded("chromium-png-opaque-64", ICON_MAX_BYTES) : canvas("webkit-png-opaque-32"),
		);
		const fitted = await fitIcon(draw);
		expect(fitted.type).toBe("image/png");
		expect(text(fitted)).not.toMatch(/sRGB|eXIf/);
		expect(draw.mock.calls).toEqual([
			["image/webp", 0.9, 64],
			["image/png", 1, 64],
			["image/png", 1, 48],
		]);
	});

	it("skips an encoding that isn't a whole icon", async () => {
		const draw: DrawIcon = async (type) =>
			type === "image/webp" ? blob(type, 100) : canvas("chromium-png-opaque-64");
		expect((await fitIcon(draw)).type).toBe("image/png");
	});

	it("gives up on an image too detailed to fit", async () => {
		const draw: DrawIcon = async (type) =>
			padded(
				type === "image/webp" ? "chromium-webp-opaque" : "chromium-png-opaque-64",
				ICON_MAX_BYTES,
			);
		await expect(fitIcon(draw)).rejects.toEqual(new IconUploadError("too-detailed"));
	});

	it("gives up when there's no canvas to draw on", async () => {
		await expect(fitIcon(async () => null)).rejects.toBeInstanceOf(IconUploadError);
	});
});

it("refuses a file too big to decode", async () => {
	const error = await encodeIcon(blob("image/png", ICON_UPLOAD_MAX_BYTES + 1)).catch((e) => e);
	expect(error).toBeInstanceOf(IconUploadError);
	expect(error.reason).toBe("too-large");
});
