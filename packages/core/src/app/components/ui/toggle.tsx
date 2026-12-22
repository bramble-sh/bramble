import { cn } from "./utils";

interface ToggleProps {
	checked: boolean;
	onChange: (next: boolean) => void;
	label: string;
	disabled?: boolean;
}

/**
 * A switch. Off is an outlined track with a small grey knob; on, the track fills with the tint
 * (its deep shade in light mode, with a white knob; the pastel in dark mode, with a knob in the
 * page colour) and the knob grows. Every pair clears 3:1. Windows contrast themes drop background
 * colours, which would leave on and off looking the same: there the knob and an "on" fill are
 * drawn in the theme's own colours.
 */
export function Toggle({ checked, onChange, label, disabled = false }: ToggleProps) {
	return (
		<button
			type="button"
			onClick={() => onChange(!checked)}
			disabled={disabled}
			aria-label={label}
			aria-pressed={checked}
			className={cn(
				"relative shrink-0 w-[46px] h-[28px] rounded-full transition-[background-color,box-shadow] duration-150 disabled:opacity-40 disabled:cursor-not-allowed",
				"forced-colors:border forced-colors:border-[ButtonText]",
				checked
					? "bg-tint-ink dark:bg-tint forced-colors:forced-color-adjust-none forced-colors:bg-[Highlight] forced-colors:border-[Highlight]"
					: "shadow-[inset_0_0_0_1.5px_var(--input-border)]",
			)}
		>
			<span
				className={cn(
					"absolute top-1/2 -translate-y-1/2 rounded-full transition-all duration-150 forced-colors:forced-color-adjust-none",
					checked
						? "inset-s-[20px] size-[24px] bg-white shadow-sm dark:inset-s-[22px] dark:size-[20px] dark:bg-background dark:shadow-none forced-colors:bg-[HighlightText]"
						: "inset-s-[6px] size-[16px] bg-muted-foreground forced-colors:bg-[ButtonText]",
				)}
			/>
		</button>
	);
}
