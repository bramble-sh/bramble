import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "./utils";

/** Something to heed before going on (a code shown once, a weak password): a soft fill in the
 *  warning colour, with no edge, so it reads as part of the screen rather than a box on it. */
export function Notice({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<div
			className={cn(
				"flex items-start gap-2.5 rounded-lg bg-warning/10 px-3.5 py-3 text-sm text-muted-foreground forced-colors:border",
				className,
			)}
		>
			<TriangleAlert aria-hidden className="w-4 h-4 mt-0.5 shrink-0 text-warning" />
			<div className="min-w-0 flex-1">{children}</div>
		</div>
	);
}
