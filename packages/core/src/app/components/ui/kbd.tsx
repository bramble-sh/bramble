import type { ReactNode } from "react";
import { cn } from "./utils";

/** A footer's key hints, where there is a keyboard. Hidden from screen readers: a button does each. */
export function KeyHints({ className, children }: { className?: string; children: ReactNode }) {
	return (
		<span
			aria-hidden
			className={cn("inline-flex items-center gap-3 pointer-coarse:hidden", className)}
		>
			{children}
		</span>
	);
}

/** Keys and what they do: "↵ Unlock". */
export function KeyHint({ keys, children }: { keys: string[]; children: ReactNode }) {
	return (
		<span className="inline-flex items-center gap-1.5">
			{keys.map((key) => (
				<kbd
					key={key}
					dir="ltr"
					className="rounded-[5px] border border-border bg-background px-1 font-sans text-[0.65rem] leading-[1rem]"
				>
					{key}
				</kbd>
			))}
			{children}
		</span>
	);
}
