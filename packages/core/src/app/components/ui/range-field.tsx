import { type ComponentProps, useId } from "react";
import { cn } from "./utils";

interface RangeFieldProps
	extends Omit<ComponentProps<"input">, "id" | "type" | "value" | "onChange"> {
	label: string;
	value: number;
	min: number;
	max: number;
	onChange: (value: number) => void;
}

/** A slider on one row: its label, the track (in the tint), and the value read out at the end. */
export function RangeField({
	label,
	value,
	min,
	max,
	onChange,
	className,
	...props
}: RangeFieldProps) {
	const id = useId();
	return (
		<div className={cn("flex flex-wrap items-center gap-x-4 gap-y-1", className)}>
			<label htmlFor={id} className="text-sm">
				{label}
			</label>
			<input
				id={id}
				type="range"
				min={min}
				max={max}
				value={value}
				onChange={(e) => onChange(Number(e.target.value))}
				className="flex-1 min-w-32 h-5 cursor-pointer accent-tint-ink bg-transparent rounded-full"
				{...props}
			/>
			<span className="w-7 text-right text-sm font-semibold tabular-nums">{value}</span>
		</div>
	);
}
