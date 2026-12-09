// An entry's icon colour, picked as the app picks it (packages/core/src/app/components/entry-icon.ts):
// one of 64, 16 hues in four tones, by a hash of the name, so an entry has the same colour in the
// app and on every page. Classes, not a style attribute: a page's CSP style-src can block an inline
// style in the shadow renderer. Twin of autofill-ui.ts's; template-parity.test.ts holds the two to
// each other and to the app's.

/** Which of the 64 tones (.tp-ic-0 to .tp-ic-63) an entry called `name` gets. */
function iconFor(name: string): number {
	let x = 2166136261;
	for (const ch of name.trim().toLowerCase()) {
		x ^= ch.codePointAt(0) ?? 0;
		x = Math.imul(x, 16777619);
	}
	return ((x ^ (x >>> 13)) >>> 0) % 64;
}

/** The tiles' rules: each tone's lightness, chroma and hue, and the tile and letters they make in
 *  light and dark, as the app's `.entry-icon`. */
function iconTones(): string {
	const tones = [
		[85, 0.075],
		[79, 0.105],
		[89, 0.05],
		[74, 0.085],
	];
	let css = `
			.tp-ic {
				background-color: oklch(var(--ic-l) var(--ic-c) var(--ic-h));
				color: oklch(33% calc(var(--ic-c) * 1.15) var(--ic-h));
			}
			.tp-dark .tp-ic {
				background-color: oklch(39% calc(var(--ic-c) * 0.8) var(--ic-h));
				color: oklch(91% calc(var(--ic-c) * 0.9) var(--ic-h));
			}
`;
	for (let i = 0; i < 64; i++) {
		const [l, c] = tones[Math.floor(i / 16)] ?? [85, 0.075];
		css += `\t\t\t.tp-ic-${i} { --ic-l: ${l}%; --ic-c: ${c}; --ic-h: ${Math.round((i % 16) * 22.5 + 8)}; }\n`;
	}
	return css;
}

export { iconFor, iconTones };
