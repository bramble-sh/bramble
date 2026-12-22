import { ChevronDown } from "lucide-react";
import { type ComponentProps, forwardRef, type ReactNode, useId } from "react";
import { FieldOutline } from "./field-outline";
import { cn } from "./utils";

interface SelectFieldProps extends Omit<ComponentProps<"select">, "id"> {
	label: string;
	error?: string;
	children: ReactNode;
}

/**
 * A filled field (like TextField) for a native <select>. A select always has a value, so its
 * label always sits small in the top of the field.
 */
export const SelectField = forwardRef<HTMLSelectElement, SelectFieldProps>(function SelectField(
	{ label, error, className, disabled, children, ...props },
	ref,
) {
	const id = useId();
	const invalid = Boolean(error);
	return (
		<div>
			<div className="relative isolate">
				<select
					ref={ref}
					id={id}
					disabled={disabled}
					aria-invalid={invalid || undefined}
					className={cn(
						"peer relative block w-full appearance-none bg-transparent",
						"px-3.5 pt-[1.1rem] pb-[0.3rem] pe-[calc(8px_+_28px*var(--icon-scale))] text-sm text-foreground cursor-pointer",
						"outline-none",
						"disabled:opacity-50 disabled:cursor-not-allowed",
						className,
					)}
					{...props}
				>
					{children}
				</select>
				<FieldOutline invalid={invalid} />
				<label
					htmlFor={id}
					className={cn(
						"pointer-events-none absolute inset-s-3.5 top-[0.25rem] origin-left rtl:origin-right",
						"whitespace-nowrap truncate max-w-[calc((100%_-_56px)/0.72)]",
						"text-sm scale-[0.72]",
						invalid ? "text-destructive" : "text-muted-foreground",
					)}
				>
					{label}
				</label>
				<ChevronDown className="pointer-events-none absolute inset-e-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
			</div>
			{error && <p className="text-xs text-destructive mt-1">{error}</p>}
		</div>
	);
});
