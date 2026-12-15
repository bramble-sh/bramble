// Turning an image someone picked into an icon that can be saved on an entry. See
// docs/entry-icons.md, "Handling images safely": the image is decoded, drawn into a small square
// and re-encoded, and only that is kept. The original bytes never are, so an SVG's markup or a
// photo's metadata can't come along.

import { bytesToBase64 } from "../util/bytes";
import { cleanIcon, ICON_SIZE } from "./icon-bytes";
import { type EntryIconType, ICON_MAX_BYTES } from "./saved";

/** Bigger than any icon needs, small enough that decoding it can't stall the app. */
export const ICON_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

const WEBP_QUALITIES = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3];
/** PNG has no quality to lower, so a detailed image is drawn smaller instead. */
const PNG_SIZES = [ICON_SIZE, 48, 32];

export class IconUploadError extends Error {
	constructor(readonly reason: "too-large" | "unreadable" | "too-detailed") {
		super(reason);
	}
}

/** Draws the decoded image `side` px square and encodes it, or null when the canvas can't. */
export type DrawIcon = (type: EntryIconType, quality: number, side: number) => Promise<Blob | null>;

/** The best encoding that fits once only the image's own parts are left (`cleanIcon`): WebP at
 *  falling quality, else PNG at falling size where the browser can't write WebP (WebKit hands back
 *  a PNG). */
export async function fitIcon(draw: DrawIcon): Promise<{ type: EntryIconType; bytes: Uint8Array }> {
	for (const quality of WEBP_QUALITIES) {
		const blob = await draw("image/webp", quality, ICON_SIZE);
		if (blob?.type !== "image/webp") break;
		const bytes = await fits("image/webp", blob);
		if (bytes) return { type: "image/webp", bytes };
	}
	for (const side of PNG_SIZES) {
		const blob = await draw("image/png", 1, side);
		const bytes = blob?.type === "image/png" ? await fits("image/png", blob) : null;
		if (bytes) return { type: "image/png", bytes };
	}
	throw new IconUploadError("too-detailed");
}

/** A picked file as a saved icon's type and base64 data. */
export async function encodeIcon(file: Blob): Promise<{ type: EntryIconType; data: string }> {
	if (file.size > ICON_UPLOAD_MAX_BYTES) throw new IconUploadError("too-large");
	const image = await decode(file);
	const { type, bytes } = await fitIcon((type, quality, side) => draw(image, type, quality, side));
	return { type, data: bytesToBase64(bytes) };
}

async function decode(file: Blob): Promise<HTMLImageElement> {
	const url = URL.createObjectURL(file);
	try {
		const image = new Image();
		image.src = url;
		await image.decode();
		return image;
	} catch {
		throw new IconUploadError("unreadable");
	} finally {
		URL.revokeObjectURL(url);
	}
}

/** The image fitted into the square, centred, its proportions kept and the rest left clear. */
function draw(
	image: HTMLImageElement,
	type: EntryIconType,
	quality: number,
	side: number,
): Promise<Blob | null> {
	const canvas = document.createElement("canvas");
	canvas.width = side;
	canvas.height = side;
	const ctx = canvas.getContext("2d");
	if (!ctx) return Promise.resolve(null);
	// An SVG without a size of its own decodes as 0 x 0; it scales to anything, so fill the square.
	const w = image.naturalWidth || side;
	const h = image.naturalHeight || side;
	const scale = Math.min(side / w, side / h);
	ctx.imageSmoothingQuality = "high";
	ctx.drawImage(image, (side - w * scale) / 2, (side - h * scale) / 2, w * scale, h * scale);
	return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function fits(type: EntryIconType, blob: Blob): Promise<Uint8Array | null> {
	const bytes = cleanIcon(type, new Uint8Array(await blob.arrayBuffer()));
	return bytes && bytes.length <= ICON_MAX_BYTES ? bytes : null;
}
