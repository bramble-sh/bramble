import type { ReactNode } from "react";
import { Button } from "./button";
import { cn } from "./utils";

/** Text tabs: the choices in a row over a hairline, the chosen one bold and underlined. */
export function Segmented({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<div
			className={cn(
				"flex gap-x-5 gap-y-1 border-b border-border text-large:flex-wrap overflow-x-auto [scrollbar-width:none]",
				className,
			)}
		>
			{children}
		</div>
	);
}

/**
 * One tab in a `Segmented`. The chosen tab is thickened with a text shadow rather than a heavier
 * weight, which would make it wider and shift its neighbours: a label within a pixel of fitting
 * used to rewrap depending on which tab was chosen ("Restore from backup" went to three lines,
 * issue #84).
 */
export function SegmentedTab({
	active,
	disabled,
	onClick,
	children,
}: {
	active: boolean;
	disabled?: boolean;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Button
			variant="link"
			size="none"
			onClick={onClick}
			disabled={disabled}
			aria-pressed={active}
			className={cn(
				"relative shrink-0 pb-2 pt-1 text-sm font-medium leading-tight text-center transition-colors disabled:opacity-50",
				"after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full",
				// A Windows contrast theme paints over the underline, so it keeps its own colour there.
				active
					? "text-foreground [text-shadow:0_0_0.6px_currentColor] after:bg-foreground forced-colors:after:bg-[CanvasText] forced-colors:after:forced-color-adjust-none"
					: "text-muted-foreground hover:text-foreground",
			)}
		>
			{children}
		</Button>
	);
}

/** Pill tabs: a few choices sharing the row's width, the chosen one filled. */
export function PillTabs({ children, className }: { children: ReactNode; className?: string }) {
	return <div className={cn("flex gap-1.5", className)}>{children}</div>;
}

/** One tab in `PillTabs`. Like `SegmentedTab`, the chosen one is thickened with a text shadow so
 * its label keeps its width. */
export function PillTab({
	active,
	onClick,
	children,
}: {
	active: boolean;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Button
			variant="link"
			size="none"
			onClick={onClick}
			aria-pressed={active}
			className={cn(
				"min-w-0 flex-1 rounded-control border px-3 py-1.5 text-sm font-medium leading-tight text-center",
				active
					? "border-foreground bg-foreground text-background hover:text-background [text-shadow:0_0_0.6px_currentColor]"
					: "border-border",
			)}
		>
			{children}
		</Button>
	);
}
