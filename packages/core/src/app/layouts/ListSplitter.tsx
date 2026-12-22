import { useLingui } from "@lingui/react/macro";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { ENTRY_MIN_WIDTH, LIST_MIN_WIDTH } from "../hooks/useTwoPane";

/** The list's width beside an open entry, as dragged (#266). A device setting like the text size:
 * localStorage, never synced. Absent means the layout's own. */
export const LIST_WIDTH_KEY = "vault-list-width";

export function readListWidth(): number | null {
	try {
		const stored = Number(localStorage.getItem(LIST_WIDTH_KEY));
		return stored >= LIST_MIN_WIDTH ? Math.round(stored) : null;
	} catch {
		return null;
	}
}

export function writeListWidth(width: number | null): void {
	try {
		if (width === null) localStorage.removeItem(LIST_WIDTH_KEY);
		else localStorage.setItem(LIST_WIDTH_KEY, String(width));
	} catch {}
}

/** The list's width as a CSS length, never squeezing the entry under its narrowest. */
export const listWidthCss = (width: number) =>
	`clamp(${LIST_MIN_WIDTH}px, ${width}px, calc(100% - ${ENTRY_MIN_WIDTH}px))`;

const STEP = 16;

/**
 * The line between the list and the open entry. Drag it, or focus it and use the arrow keys
 * (Shift for bigger steps, Home and End for the limits), to give the list more room; a double
 * click puts it back. A long translation ("Wiederverwendet") needs the room (#266).
 */
export function ListSplitter({
	list,
	listId,
	onResize,
}: {
	list: RefObject<HTMLElement | null>;
	listId: string;
	onResize: (width: number | null) => void;
}) {
	const { t } = useLingui();
	// What the layout gave the list, and the most it could take, as the window resizes.
	const [bounds, setBounds] = useState({ now: LIST_MIN_WIDTH, max: LIST_MIN_WIDTH });
	const drag = useRef<{ x: number; width: number } | null>(null);
	const [dragging, setDragging] = useState(false);

	useLayoutEffect(() => {
		const pane = list.current;
		const row = pane?.parentElement;
		if (!pane || !row || typeof ResizeObserver === "undefined") return;
		const measure = () =>
			setBounds({
				now: Math.round(pane.getBoundingClientRect().width),
				max: Math.max(LIST_MIN_WIDTH, Math.floor(row.clientWidth - ENTRY_MIN_WIDTH)),
			});
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(pane);
		observer.observe(row);
		return () => observer.disconnect();
	}, [list]);

	// Read from the page, not `bounds`: a second key press can land before the observer reports the first.
	const current = () => list.current?.getBoundingClientRect().width ?? bounds.now;
	const resize = (width: number) =>
		onResize(Math.round(Math.min(bounds.max, Math.max(LIST_MIN_WIDTH, width))));
	// With the list on the right (a right-to-left language), moving left widens it.
	const towardEntry = (el: HTMLElement) => (getComputedStyle(el).direction === "rtl" ? -1 : 1);
	const stop = () => {
		drag.current = null;
		setDragging(false);
	};

	return (
		// biome-ignore lint/a11y/useSemanticElements: an <hr> can't take focus or be dragged; a focusable separator is the ARIA window splitter.
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label={t`Resize list`}
			aria-controls={listId}
			aria-valuenow={bounds.now}
			aria-valuemin={LIST_MIN_WIDTH}
			aria-valuemax={bounds.max}
			tabIndex={0}
			data-dragging={dragging || undefined}
			onPointerDown={(e) => {
				if (e.button !== 0) return;
				// No text selection while dragging.
				e.preventDefault();
				e.currentTarget.setPointerCapture(e.pointerId);
				drag.current = { x: e.clientX, width: current() };
				setDragging(true);
			}}
			onPointerMove={(e) => {
				if (drag.current) {
					resize(drag.current.width + (e.clientX - drag.current.x) * towardEntry(e.currentTarget));
				}
			}}
			onPointerUp={stop}
			onPointerCancel={stop}
			onDoubleClick={() => onResize(null)}
			onKeyDown={(e) => {
				const by = e.shiftKey ? STEP * 4 : STEP;
				const step = by * towardEntry(e.currentTarget);
				if (e.key === "ArrowLeft") resize(current() - step);
				else if (e.key === "ArrowRight") resize(current() + step);
				else if (e.key === "Home") resize(LIST_MIN_WIDTH);
				else if (e.key === "End") resize(bounds.max);
				else return;
				e.preventDefault();
			}}
			// Overlaps the list's border, half on each pane, so it takes no room of its own. A line
			// shows on hover, focus and drag; touch gets a wider grip.
			className="relative z-10 -mx-1 w-2 pointer-coarse:-mx-3 pointer-coarse:w-6 shrink-0 cursor-col-resize touch-none select-none fold:hidden after:absolute after:inset-y-0 after:left-1/2 after:w-0.5 after:-translate-x-1/2 after:transition-colors hover:after:bg-border focus-visible:after:bg-ring data-[dragging]:after:bg-ring"
		/>
	);
}
