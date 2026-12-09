import type { ReactNode } from "react";

/** A key, in the footers' "↵ Unlock" hints. */
export function Kbd({ children }: { children: ReactNode }) {
	return (
		<kbd className="rounded-[5px] border border-border bg-background px-1 font-sans text-[0.65rem] leading-4">
			{children}
		</kbd>
	);
}
