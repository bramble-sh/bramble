import { cn } from "./utils";

/** Field scale. `sm` is for dense panels and `search` for the list's search, a slim pill;
 * everything else stays on the default. */
export type FieldSize = "md" | "sm" | "search";

/**
 * The filled box behind a field: the fill, a 1px edge at 3:1 against the page, and a 2px ring in
 * the tint while the control in it has focus. Shared by every field control so the treatment can't
 * drift between them. It sits behind the control (`-z-10`), so the field's wrapper must be
 * `isolate`, or the fill would slide under the surface the field is on.
 *
 * It must come after the control, as its sibling: focus reaches it through `peer-focus`. A
 * composite field whose control is nested deeper passes `group-focus-within` classes instead.
 */
export function FieldOutline({ invalid, className }: { invalid?: boolean; className?: string }) {
	return (
		<div
			aria-hidden
			className={cn(
				"pointer-events-none absolute inset-0 -z-10 rounded-lg border border-input-border bg-input-background transition-[border-color,box-shadow] duration-150",
				"peer-focus:border-tint-ink peer-focus:ring-1 peer-focus:ring-tint-ink",
				"forced-colors:border-[CanvasText]",
				invalid && "border-destructive peer-focus:border-destructive peer-focus:ring-destructive",
				className,
			)}
		/>
	);
}

/**
 * Keeps a multi-line control's text below its floated label. A border, not padding: padding scrolls
 * away with the text, which then runs through the label. Forced colors would paint a transparent
 * border, so the control opts out of them there and takes the system's text color itself.
 */
export const BELOW_LABEL =
	"border-t-[1.4rem] border-transparent forced-colors:forced-color-adjust-none forced-colors:text-[CanvasText]";

/** The same look drawn on a plain input or textarea, for a field that needs its placeholder (a
 *  code's format, an example) and so can't float its label the way TextField does. */
export const FIELD_BOX =
	"block w-full rounded-lg border border-input-border bg-input-background px-3.5 py-2.5 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-[border-color,box-shadow] duration-150 focus:border-tint-ink focus:ring-1 focus:ring-tint-ink disabled:opacity-50 forced-colors:border-[CanvasText]";
