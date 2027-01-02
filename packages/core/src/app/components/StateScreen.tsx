import { Loader2 } from "lucide-react";
import type { ComponentType, ReactNode } from "react";
import { cn } from "./ui/utils";

interface StateScreenProps {
	icon?: ComponentType<{ className?: string }>;
	/** What is going on, in a few words. */
	title?: ReactNode;
	/** Between the title and the line, the full width: the symbols to compare. */
	content?: ReactNode;
	/** The line under it: what to do, or what happens next. */
	text?: ReactNode;
	/** Buttons, the main one first. */
	actions?: ReactNode;
	/** Under the buttons: small print, an error. */
	children?: ReactNode;
	/** Something is wrong, so the icon is in the warning colour. */
	warning?: boolean;
	/** Waiting on something else: a spinner under the text. */
	busy?: boolean;
	/** For a list with nothing to show: grey and small, next to the screens that ask for something. */
	quiet?: boolean;
	className?: string;
}

/**
 * A screen, page or dialog that is one message and what to do about it, in the middle of the room
 * it is given: a column flex parent, or `min-h-full` in a scrolling one. Everything is a size
 * smaller where that room is narrow (a phone, a small window).
 */
export function StateScreen({
	icon: Icon,
	title,
	content,
	text,
	actions,
	children,
	warning,
	busy,
	quiet,
	className,
}: StateScreenProps) {
	return (
		<div className={cn("@container flex w-full flex-1 flex-col", className)}>
			<div className="flex flex-1 flex-col items-center justify-center-safe px-2 py-6 text-center">
				{Icon && (
					<span
						aria-hidden
						className={cn(
							"icon-sized [&>svg]:stroke-[1.75]",
							quiet
								? "mb-2.5 text-muted-foreground [&>svg]:size-6.5 @sm:[&>svg]:size-7.5"
								: "mb-3 text-tint-ink [&>svg]:size-9 @sm:mb-3.5 @sm:[&>svg]:size-11.5",
							warning && "text-warning",
						)}
					>
						<Icon />
					</span>
				)}
				{title && (
					<h2 className="max-w-[24rem] font-heading text-xl leading-tight text-balance @sm:text-2xl">
						{title}
					</h2>
				)}
				{content && <div className="mt-5 mb-3.5 w-full">{content}</div>}
				{text && (
					<p
						className={cn(
							"max-w-[24rem] text-sm text-balance text-muted-foreground @sm:text-base",
							title && !content && "mt-1.5",
						)}
					>
						{text}
					</p>
				)}
				{busy && (
					<Loader2 aria-hidden className="mt-4 size-5.5 animate-spin text-muted-foreground" />
				)}
				{actions && <div className="mt-5 flex flex-wrap justify-center gap-2">{actions}</div>}
				{children && (
					<div className="mt-3.5 max-w-[22rem] space-y-3 text-xs text-balance text-muted-foreground">
						{children}
					</div>
				)}
			</div>
		</div>
	);
}
