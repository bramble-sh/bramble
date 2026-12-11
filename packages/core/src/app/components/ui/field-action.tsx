import { Button, type ButtonProps } from "./button";
import { cn } from "./utils";

/** An icon button inside a form's field (generate, scan, reveal), in the tint so it reads as
 * something to press beside the field's own grey icon. */
export function FieldAction({ className, ...props }: Omit<ButtonProps, "variant" | "size">) {
	return (
		<Button
			variant="ghost"
			size="none"
			className={cn("p-1.5 text-tint-ink", className)}
			{...props}
		/>
	);
}
