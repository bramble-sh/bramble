import {
	type ComponentProps,
	forwardRef,
	type ReactNode,
	type RefObject,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
} from "react";
import { BELOW_LABEL, FieldOutline } from "./field-outline";
import { cn } from "./utils";

export interface TextAreaProps extends Omit<ComponentProps<"textarea">, "id" | "placeholder"> {
	label: string;
	error?: string;
	/** Grow with the content from `rows` up to a capped height, then scroll. */
	autoGrow?: boolean;
	/** Rendered inside the outline, under the text (the notes toolbar). */
	footer?: ReactNode;
}

function fitToContent(el: HTMLTextAreaElement) {
	// Pin the wrapper so collapsing the textarea to measure can't clamp an ancestor's scroll.
	const wrap = el.parentElement;
	if (wrap) wrap.style.minHeight = `${wrap.offsetHeight}px`;
	// No scrollbar while measuring: it would narrow the text and overstate the height.
	el.style.overflowY = "hidden";
	el.style.height = "auto";
	const content = el.scrollHeight;
	// scrollHeight leaves out the border the label sits in; the height we set includes it.
	const height = content + el.offsetHeight - el.clientHeight;
	// 0 when not laid out (display: none); the ResizeObserver refits once shown.
	if (content) {
		el.style.height = `${height}px`;
		if (height > Number.parseFloat(getComputedStyle(el).maxHeight)) el.style.overflowY = "auto";
	}
	if (wrap) wrap.style.minHeight = "";
}

// JS, not CSS `field-sizing`: our minimum Chromium (116), Firefox (128) and older WebKit lack it.
function useAutoGrow(ref: RefObject<HTMLTextAreaElement | null>, enabled: boolean) {
	useLayoutEffect(() => {
		const el = ref.current;
		if (!enabled || !el) return;
		const refit = () => fitToContent(el);
		// react-hook-form's register, reset and setValue assign el.value without an input event.
		const own = Object.getOwnPropertyDescriptor(el, "value");
		const base = own ?? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
		Object.defineProperty(el, "value", {
			configurable: true,
			get: () => base?.get?.call(el),
			set: (value: string) => {
				base?.set?.call(el, value);
				refit();
			},
		});
		// Width or viewport changes rewrap or reclamp it; deferred so the resize can't loop the observer.
		let frame = 0;
		const observer = new ResizeObserver(() => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(refit);
		});
		observer.observe(el);
		el.addEventListener("input", refit);
		refit();
		return () => {
			el.removeEventListener("input", refit);
			observer.disconnect();
			cancelAnimationFrame(frame);
			if (own) Object.defineProperty(el, "value", own);
			else Reflect.deleteProperty(el, "value");
		};
	}, [ref, enabled]);
}

/** Multi-line text field (filled like TextField), its label resting on the first line. */
export const TextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(function TextArea(
	{ label, error, className, disabled, rows = 3, autoGrow = false, footer, ...props },
	ref,
) {
	const id = useId();
	const invalid = Boolean(error);
	const inner = useRef<HTMLTextAreaElement>(null);
	useImperativeHandle(ref, () => inner.current as HTMLTextAreaElement, []);
	useAutoGrow(inner, autoGrow);
	return (
		<div>
			<div className="group relative isolate">
				<textarea
					ref={inner}
					id={id}
					rows={rows}
					disabled={disabled}
					placeholder=" "
					aria-invalid={invalid || undefined}
					className={cn(
						"peer relative block w-full appearance-none bg-transparent",
						"px-3.5 pb-2.5 text-sm text-foreground resize-none",
						BELOW_LABEL,
						"placeholder-transparent outline-none",
						"disabled:opacity-50 disabled:cursor-not-allowed",
						autoGrow && "max-h-[60vh]",
						className,
					)}
					{...props}
				/>
				{footer}
				<FieldOutline invalid={invalid} />
				<label
					htmlFor={id}
					className={cn(
						"pointer-events-none absolute inset-s-3.5 top-[1.4rem] origin-left rtl:origin-right",
						"whitespace-nowrap truncate max-w-[calc(100%_-_28px)] peer-focus:max-w-[calc((100%_-_28px)/0.72)] peer-[:not(:placeholder-shown)]:max-w-[calc((100%_-_28px)/0.72)]",
						"text-sm text-muted-foreground transition-all duration-150",
						"peer-focus:top-[0.25rem] peer-focus:scale-[0.72]",
						"peer-[:not(:placeholder-shown)]:top-[0.25rem] peer-[:not(:placeholder-shown)]:scale-[0.72]",
						"peer-[:not(:placeholder-shown)]:transition-none",
						invalid && "text-destructive",
					)}
				>
					{label}
				</label>
			</div>
			{error && <p className="text-xs text-destructive mt-1">{error}</p>}
		</div>
	);
});
