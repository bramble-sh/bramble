import { useLingui } from "@lingui/react/macro";
import { X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { Button } from "./button";
import { cn } from "./utils";

interface ModalProps {
	open: boolean;
	onClose: () => void;
	// When false, backdrop clicks and Esc don't dismiss, for must-acknowledge
	// dialogs (e.g. a one-time recovery code the user has to save first).
	dismissable?: boolean;
	className?: string;
	/** Backdrop styling; defaults to a 50% blurred scrim. Override to dim harder. */
	backdropClassName?: string;
	children: React.ReactNode;
}

const FOCUSABLE =
	'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

let scrollLocks = 0;
let unlockedOverflow = "";

/** Counted, as dialogs stack and can close in any order: the last one to close unlocks. */
function lockPageScroll(): () => void {
	const { style } = document.body;
	if (scrollLocks++ === 0) {
		unlockedOverflow = style.overflow;
		style.overflow = "hidden";
	}
	return () => {
		if (--scrollLocks === 0) style.overflow = unlockedOverflow;
	};
}

/**
 * A modal over a dimmed, blurred screen: centred, or a sheet from the bottom on a phone. Focus
 * moves into it as it opens (to a field marked autoFocus, else the first control), Tab and
 * Shift+Tab stay inside it, and it goes back to what opened it on close. Esc and the backdrop
 * dismiss it when `dismissable`. A heading in it is drawn as a screen title.
 */
export function Modal({
	open,
	onClose,
	dismissable = true,
	className,
	backdropClassName = "bg-black/50 backdrop-blur-sm",
	children,
}: ModalProps) {
	const { t } = useLingui();
	const dialog = useRef<HTMLDivElement>(null);
	const titleId = useId();
	const close = useRef(onClose);
	useEffect(() => {
		close.current = onClose;
	});

	useEffect(() => {
		if (!open) return;
		const el = dialog.current;
		if (!el) return;
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		// Named by its heading, so a screen reader says which dialog it is as focus moves in.
		const heading = el.querySelector("h1, h2, h3");
		if (heading) {
			heading.id ||= titleId;
			el.setAttribute("aria-labelledby", heading.id);
		}
		// After the children's own effects, so a field that focused itself keeps focus.
		const frame = requestAnimationFrame(() => {
			if (el.contains(document.activeElement)) return;
			(el.querySelector<HTMLElement>(FOCUSABLE) ?? el).focus();
		});
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && dismissable) {
				close.current();
				return;
			}
			if (e.key !== "Tab") return;
			const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
				(n) => n.offsetParent !== null || n === document.activeElement,
			);
			if (items.length === 0) {
				e.preventDefault();
				el.focus();
				return;
			}
			const first = items[0] as HTMLElement;
			const last = items[items.length - 1] as HTMLElement;
			const at = document.activeElement;
			if (e.shiftKey && (at === first || !el.contains(at))) {
				e.preventDefault();
				last.focus();
			} else if (!e.shiftKey && (at === last || !el.contains(at))) {
				e.preventDefault();
				first.focus();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener("keydown", onKey);
			if (opener?.isConnected) opener.focus();
		};
	}, [open, dismissable, titleId]);

	// Lock page scroll while open so the dimmed page behind can't move.
	useEffect(() => (open ? lockPageScroll() : undefined), [open]);

	if (!open) return null;
	// Portal to <body> so the fixed overlay is viewport-relative (not trapped by an
	// ancestor's containing block / stacking context) and dims the whole page.
	return createPortal(
		// Portaled outside #root, so it keeps clear of the safe areas itself: a folded iPhone Duo puts
		// its status bar down the right edge.
		<div className="fixed inset-0 z-50 flex items-center justify-center pt-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pointer-coarse:max-sm:items-end pointer-coarse:max-sm:p-0">
			<button
				type="button"
				aria-label={t`Close`}
				tabIndex={-1}
				onClick={dismissable ? onClose : undefined}
				className={cn("absolute inset-0", backdropClassName)}
			/>
			<div
				ref={dialog}
				role="dialog"
				aria-modal="true"
				tabIndex={-1}
				className={cn(
					"relative w-full max-w-md rounded-2xl border border-border bg-card shadow-2xl shadow-black/30 outline-none",
					"[&_h2]:font-heading [&_h3:first-child]:font-heading",
					// A sheet on a phone: full width, from the bottom, its content clear of the home
					// indicator and of a status bar at the side.
					"pointer-coarse:max-sm:max-w-none pointer-coarse:max-sm:rounded-b-none pointer-coarse:max-sm:border-x-0 pointer-coarse:max-sm:border-b-0 pointer-coarse:max-sm:pb-[env(safe-area-inset-bottom)] pointer-coarse:max-sm:pl-[env(safe-area-inset-left)] pointer-coarse:max-sm:pr-[env(safe-area-inset-right)]",
					// Never taller than the viewport (popup windows are short), scroll
					// the body instead of clipping the title/actions off-screen.
					"max-h-[calc(100vh-2rem)] overflow-y-auto",
					className,
				)}
			>
				{children}
			</div>
		</div>,
		document.body,
	);
}

/** A dialog's title row, as the app's dialogs have it: the title, and an X that closes. */
export function ModalHeader({
	title,
	onClose,
	disabled,
	as: Heading = "h2",
}: {
	title: ReactNode;
	onClose: () => void;
	/** While something can't be stopped halfway. */
	disabled?: boolean;
	as?: "h2" | "h3";
}) {
	const { t } = useLingui();
	return (
		<div className="flex items-center justify-between gap-2">
			<Heading className="text-lg">{title}</Heading>
			<Button
				variant="ghost"
				size="none"
				onClick={onClose}
				disabled={disabled}
				className="-me-2 p-1.5"
				aria-label={t`Close`}
			>
				<X className="w-4 h-4" />
			</Button>
		</div>
	);
}
