// A vault's colour: a key, not a hex value, so the theme can tune the shades. Synced like the
// name and cached on the registry record. See docs/multiple-vaults.md "Vault colours".

export const VAULT_COLORS = [
	"berry",
	"leaf",
	"sky",
	"honey",
	"rust",
	"teal",
	"rose",
	"slate",
	// Black and white, for no colour at all: black on light and white on dark.
	"mono",
] as const;

export type VaultColor = (typeof VAULT_COLORS)[number];

const isVaultColor = (raw: unknown): raw is VaultColor =>
	typeof raw === "string" && (VAULT_COLORS as readonly string[]).includes(raw);

/** A stored or synced colour, or undefined for anything that isn't one. */
export function parseVaultColor(raw: unknown): VaultColor | undefined {
	return isVaultColor(raw) ? raw : undefined;
}

// Black and white is only ever chosen, never handed out.
const HANDED_OUT = VAULT_COLORS.filter((c) => c !== "mono");

/** The first colour none of `used` has, starting over once all are taken. */
export function nextFreeColor(used: readonly (string | undefined)[]): VaultColor {
	const taken = new Set(used.filter(isVaultColor));
	return HANDED_OUT.find((c) => !taken.has(c)) ?? "berry";
}

interface VaultColorClass {
	/** The ring, and text in the vault's colour. */
	text: string;
	/** An avatar: the pastel, with letters dark enough to read on it. */
	soft: string;
	/** A solid swatch. */
	swatch: string;
	/** A light wash behind a group of its rows. Made for a dark surface. */
	wash: string;
}

// Each key is a pastel tint (`.tint-<key>` in styles/theme.css); `tinted` recomputes the tint's
// shades for the element, so a list of vaults shows each in its own colour.
const tone = (key: VaultColor | "none"): VaultColorClass => ({
	text: `tinted tint-${key} text-tint-ink`,
	soft: `tinted tint-${key} bg-tint text-on-tint`,
	swatch: `tinted tint-${key} bg-tint`,
	wash: `tinted tint-${key} bg-tint/14`,
});

const CLASSES = Object.fromEntries(VAULT_COLORS.map((c) => [c, tone(c)])) as Record<
	VaultColor,
	VaultColorClass
>;

const PLAIN: VaultColorClass = tone("none");

/** Classes for a vault's colour; Bramble's own tint (Old rose) when it has none. */
export function vaultColorClass(color: string | undefined): VaultColorClass {
	const c = parseVaultColor(color);
	return c ? CLASSES[c] : PLAIN;
}
