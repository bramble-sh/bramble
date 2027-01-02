import { type RefObject, useLayoutEffect, useRef } from "react";

/** Puts a block in the middle of its parent's height as `screen` opens and when the window changes
 * size, not as the block grows: a form's warnings would move the field being typed in. */
export function useCentered(on: boolean, screen: string): RefObject<HTMLDivElement | null> {
	const ref = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new screen is a new block to place.
	useLayoutEffect(() => {
		const block = ref.current;
		const space = block?.parentElement;
		if (!on || !block || !space) return;
		const place = () => {
			block.style.marginTop = "";
			const { paddingTop, paddingBottom } = getComputedStyle(space);
			const free =
				space.clientHeight -
				(Number.parseFloat(paddingTop) || 0) -
				(Number.parseFloat(paddingBottom) || 0) -
				block.offsetHeight;
			block.style.marginTop = `${Math.max(0, Math.floor(free / 2))}px`;
		};
		place();
		window.addEventListener("resize", place);
		return () => {
			window.removeEventListener("resize", place);
			block.style.marginTop = "";
		};
	}, [on, screen]);
	return ref;
}
