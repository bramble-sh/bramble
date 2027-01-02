import { useLingui } from "@lingui/react/macro";
import { GripVertical } from "lucide-react";
import type { ReactNode } from "react";
import type { useDragReorder } from "../../hooks/useDragReorder";
import { cn } from "./utils";

/** A row of a list `useDragReorder` sorts, led by the handle that moves it. */
export function SortRow({
	sort,
	index,
	name,
	fixed,
	className,
	handleClassName,
	children,
}: {
	sort: ReturnType<typeof useDragReorder>;
	index: number;
	/** What the handle and the announcements call the row. */
	name: string;
	/** No handle: the list has nothing to reorder. */
	fixed?: boolean;
	className?: string;
	handleClassName?: string;
	children: ReactNode;
}) {
	const { t } = useLingui();
	const lifted = sort.lifted === index;
	return (
		<div
			data-sort-row={fixed ? undefined : ""}
			style={sort.dragging ? { transform: `translateY(${sort.offsetOf(index)}px)` } : undefined}
			className={cn(
				"flex bg-background",
				className,
				lifted && "relative z-10 rounded-xl shadow-lg ring-1 ring-border px-2 -mx-2",
				sort.dragging && !lifted && "opacity-60 transition-transform duration-150 ease-out",
			)}
		>
			{!fixed && (
				<button
					type="button"
					{...sort.handleProps(index, name)}
					aria-label={t`Move ${name}`}
					className={cn(
						"icon-sized shrink-0 -ms-1 p-0.5 rounded touch-none cursor-grab",
						"text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
						handleClassName,
						lifted && "text-tint-ink cursor-grabbing",
					)}
				>
					<GripVertical className="w-4 h-4" />
				</button>
			)}
			{children}
		</div>
	);
}
