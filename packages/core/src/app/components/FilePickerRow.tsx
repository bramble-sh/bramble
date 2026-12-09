import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { useCan, usePlatform } from "../../context/PlatformContext";
import { LIST_ROW, RowTile } from "./list-row";

/**
 * A row in a list that opens the OS file picker. Shared by the import and restore screens,
 * which is the point: the two used to carry their own copies, and the mobile `accept` rule
 * was fixed in one and unknown to the other (github issue #36).
 *
 * Two behaviours live here rather than in the callers, because both are easy to omit and
 * neither fails loudly: arming the auto-lock grace before the picker backgrounds the app,
 * and clearing the input value afterwards so re-picking the same file fires `change` again.
 * The input is hidden from sight, not from the keys: Tab reaches it and Space opens the picker.
 */
export function FilePickerRow({
	accept,
	icon,
	iconName,
	title,
	subtitle,
	trailing,
	onPick,
}: {
	/** Extensions to filter by on desktop. Dropped on mobile, where native pickers match on
	 * MIME type and grey out anything they can't map. */
	accept?: string;
	icon: ReactNode;
	/** Colour the tile as an entry of this name would be (the import screen's providers). */
	iconName?: string;
	title: ReactNode;
	subtitle: ReactNode;
	trailing?: ReactNode;
	onPick: (file: File | undefined) => Promise<void> | void;
}) {
	const { shell } = usePlatform();
	const filterByExtension = useCan("filePickerAcceptFilter");

	return (
		<label className={LIST_ROW}>
			<input
				type="file"
				accept={filterByExtension ? accept : undefined}
				className="sr-only"
				// Keep the vault unlocked while the OS picker backgrounds the app (mobile).
				onClick={() => shell.notifyFilePickerOpening?.()}
				onChange={(e) => {
					// Reset the value after handling so re-picking the same file fires onChange again.
					const input = e.currentTarget;
					void Promise.resolve(onPick(input.files?.[0])).finally(() => {
						input.value = "";
					});
				}}
			/>
			<RowTile name={iconName}>{icon}</RowTile>
			<div className="min-w-0 flex-1">
				<p className="text-base font-semibold leading-tight">{title}</p>
				<p className="text-xs leading-snug text-muted-foreground">{subtitle}</p>
			</div>
			{trailing ?? <ChevronRight className="flex-none w-4 h-4 text-muted-foreground" />}
		</label>
	);
}
