import { Plus } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "./button";

/** A form's group heading, small and italic like Settings' group names, with an optional action
 * at the right ("+ Add URL"). */
export function FormSectionHeading({ title, action }: { title: ReactNode; action?: ReactNode }) {
	return (
		<div className="flex flex-wrap items-baseline justify-between gap-x-2 pt-2 pb-1">
			<span className="font-heading font-normal italic text-sm text-muted-foreground">{title}</span>
			{action}
		</div>
	);
}

/** The action beside a group heading: words in the tint, led by a plus. */
export function FormSectionAdd({
	onClick,
	children,
}: {
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Button
			variant="text"
			size="none"
			onClick={onClick}
			className="gap-1 py-0.5 text-sm whitespace-nowrap"
		>
			<Plus className="w-3.5 h-3.5" />
			{children}
		</Button>
	);
}
