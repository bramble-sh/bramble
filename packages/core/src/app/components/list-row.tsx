import type { ReactNode } from "react";
import { entryIconStyle } from "./entry-icon";
import { cn } from "./ui/utils";

/** A list row's look, as the vault picker's: a hairline under it, a fill under the pointer, the
 *  tint's ring for the keys. Shared by the file pickers (FilePickerRow) and the
 *  import screen's other rows. */
export const LIST_ROW =
	"group flex w-full items-center gap-3 border-b border-border px-2 py-2.5 text-start cursor-pointer transition-colors hover:bg-muted has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-tint-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-tint-ink";

/** The round tile at a row's start: an entry's soft colour for `name`, else a quiet grey. */
export function RowTile({ name, children }: { name?: string; children: ReactNode }) {
	return (
		<div
			aria-hidden
			style={name ? entryIconStyle(name) : undefined}
			className={cn(
				"icon-sized flex-none w-[38px] h-[38px] rounded-control flex items-center justify-center text-[0.72rem] font-semibold forced-colors:border",
				name ? "entry-icon" : "bg-muted text-muted-foreground",
			)}
		>
			{children}
		</div>
	);
}
