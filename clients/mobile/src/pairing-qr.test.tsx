import { ShortCodeQr } from "@core/app/screens/Settings/components/AddDevice";
import { formatShortCode, mintShortCode } from "@core/sync/short-code";
import { DEFAULT_RELAY } from "@core/sync/transport/relay-url";
import jsQR from "jsqr";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

// The logo hides part of the code, which the QR's error correction has to make up for whatever the
// digits are. Read here by the decoder the Android app scans with.

/** Pixels to a square. */
const SCALE = 4;

/** The dialog's QR as pixels, its logo a solid block: black or white, the most it can hide. */
function draw(code: string, logo: 0 | 255) {
	const html = renderToStaticMarkup(<ShortCodeQr code={code} title="QR code" />);
	const across = Number(html.match(/viewBox="0 0 (\d+) /)?.[1]);
	const squares = html.match(/<path fill="#000000" d="([^"]+)"/)?.[1] ?? "";
	const hidden = Number(html.match(/data-testid="qr-logo"[^>]*width:([\d.]+)%/)?.[1] ?? 0) / 100;
	const size = across * SCALE;
	const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
	const fill = (x: number, y: number, w: number, h: number, value: number) => {
		for (let row = y * SCALE; row < (y + h) * SCALE; row++)
			for (let col = x * SCALE; col < (x + w) * SCALE; col++)
				pixels.fill(value, (row * size + col) * 4, (row * size + col) * 4 + 3);
	};
	// The runs QRCodeSVG draws: "M4,2 h7v1H4z", or "M4 2h1v1H4z" for a single square.
	for (const [, x, y, w] of squares.matchAll(/M(\d+)[ ,](\d+) ?h(\d+)v1H\d+z/g))
		fill(Number(x), Number(y), Number(w), 1, 0);
	const hole = Math.round(hidden * across);
	fill((across - hole) / 2, (across - hole) / 2, hole, hole, logo);
	return { pixels, size, across, hole };
}

describe("the logo QR", () => {
	it("reads whatever the digits, with everything under the logo gone", () => {
		for (let i = 0; i < 60; i++) {
			const code = formatShortCode(mintShortCode(DEFAULT_RELAY));
			for (const logo of [0, 255] as const) {
				const { pixels, size, across, hole } = draw(code, logo);
				expect([across, hole]).toEqual([29, 7]);
				expect(jsQR(pixels, size, size)?.data, `${code} under ${logo}`).toBe(code);
			}
		}
	});

	it("reads with a relay after @, which has no logo", () => {
		const code = "4821-0937-5526-1841 @ relay.example.com";
		const { pixels, size, hole } = draw(code, 255);
		expect(hole).toBe(0);
		expect(jsQR(pixels, size, size)?.data).toBe(code);
	});
});
