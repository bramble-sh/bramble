// The image icons already in the vault, for giving one to another entry. See docs/entry-icons.md,
// "Picking an icon yourself".

import { type EntryIcon, entryIcon, iconDataUrl } from "./saved";

export interface VaultIcon {
	/** The first entry that uses it: a short key for the image. */
	id: string;
	/** The user's own, as it will be on the entry it's picked for: a later fetch won't replace it. */
	icon: Extract<EntryIcon, { data: string }>;
	/** The entries that use it. */
	names: string[];
}

/** Every uploaded or fetched icon in `entries`, once each: the most used first, then by name. */
export function vaultIcons(
	entries: readonly { id: string; name: string; icon?: unknown }[],
): VaultIcon[] {
	const byImage = new Map<string, VaultIcon & { uses: number }>();
	for (const { id, name, icon: raw } of entries) {
		const icon = entryIcon(raw);
		if (!icon || icon.source === "builtin") continue;
		const image = `${icon.type},${icon.data}`;
		let held = byImage.get(image);
		if (!held) {
			if (!iconDataUrl(icon)) continue;
			held = { id, icon: { ...icon, source: "user" }, names: [], uses: 0 };
			byImage.set(image, held);
		}
		held.uses++;
		if (name.trim()) held.names.push(name);
	}
	const { compare } = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
	const icons = [...byImage.values()];
	for (const icon of icons) icon.names.sort(compare);
	return icons
		.sort((a, b) => b.uses - a.uses || compare(a.names[0] ?? "", b.names[0] ?? ""))
		.map(({ uses: _, ...icon }) => icon);
}

/** The icons an entry with `query` in its name uses, the names that match first. */
export function searchVaultIcons(icons: VaultIcon[], query: string): VaultIcon[] {
	const q = query.trim().toLowerCase();
	if (!q) return icons;
	const matches = (name: string) => name.toLowerCase().includes(q);
	return icons
		.filter((icon) => icon.names.some(matches))
		.map((icon) => ({
			...icon,
			names: [...icon.names.filter(matches), ...icon.names.filter((name) => !matches(name))],
		}));
}
