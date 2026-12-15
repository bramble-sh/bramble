import type { ReactNode } from "react";
import {
	type BuiltinIcon,
	builtinIcon,
	builtinIconStyle,
	packIcon,
} from "../../entry-icons/builtin";
import { entryIcon, iconDataUrl, isUserIcon } from "../../entry-icons/saved";
import { useFlag } from "../../hooks/useFlag";
import { entryIconStyle } from "./entry-icon";
import { cn } from "./ui/utils";

/**
 * An entry's tile. The first of these that exists wins (docs/entry-icons.md): an icon the user
 * picked, its site's icon from the built-in pack, an icon saved automatically, and the coloured
 * tile with `children` (its initials or type icon). With the entryIcons flag off it is always the
 * coloured tile. Decoration only, so hidden from screen
 * readers; `className` sizes and places it.
 */
export function EntryTile({
	name,
	site,
	icon,
	className,
	children,
}: {
	name: string;
	site?: string;
	/** The entry's saved icon as stored, checked here by `entryIcon`. */
	icon?: unknown;
	className?: string;
	children: ReactNode;
}) {
	const iconsOn = useFlag("entryIcons");
	const saved = iconsOn ? entryIcon(icon) : null;
	const fromPack = iconsOn && site ? builtinIcon(site) : null;
	const chosen = isUserIcon(saved) || !fromPack ? saved : null;
	if (chosen?.source === "builtin") {
		// A key this build's pack doesn't have (a newer build's) falls through.
		const picked = packIcon(chosen.key);
		if (picked) return <PackTile icon={picked} className={className} />;
	} else if (chosen) {
		// Bytes that aren't an icon-sized PNG or WebP are never handed to the decoder.
		const src = iconDataUrl(chosen);
		if (src) {
			return (
				<img
					alt=""
					aria-hidden
					src={src}
					className={cn(className, "object-contain rounded-[22%]")}
				/>
			);
		}
	}
	if (fromPack) return <PackTile icon={fromPack} className={className} />;
	return (
		<span aria-hidden style={entryIconStyle(name)} className={cn(className, "entry-icon")}>
			{children}
		</span>
	);
}

function PackTile({ icon, className }: { icon: BuiltinIcon; className?: string }) {
	return (
		<span
			aria-hidden
			data-dark={icon.dark !== undefined || undefined}
			style={builtinIconStyle(icon)}
			className={cn(className, "site-icon rounded-[22%]")}
		/>
	);
}
