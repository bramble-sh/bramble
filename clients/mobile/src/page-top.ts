import { Capacitor } from "@capacitor/core";

const CONTROLS =
	"a[href], button, input, select, textarea, [role='button'], [role='switch'], [role='tab']";

/** Whether the scroll took a control that was on screen under the status bar, which takes a tap
 * there to scroll the page, or off the top (landscape has no status bar). */
function controlUnderStatusBar(): boolean {
	const root = document.getElementById("root");
	const bar = root ? Number.parseFloat(getComputedStyle(root).paddingTop) || 0 : 0;
	return [...document.querySelectorAll(CONTROLS)].some((el) => {
		const r = el.getBoundingClientRect();
		return r.height > 0 && r.top < bar && r.bottom + window.scrollY > 0;
	});
}

/**
 * On iOS a number pad, or the Passwords bar over the keyboard, takes 44pt off WebKit's viewport
 * and it scrolls the page up by that. That lifts what's just above the keyboard into view, such as
 * the lock screen's Face ID button, but on a form it slides the top bar under the status bar, where
 * a tap on Save scrolls instead of saving. This puts the page back when a control went under the
 * status bar, unless the field being typed in needs the scroll to be seen.
 */
export function keepPageTop(): void {
	if (Capacitor.getPlatform() !== "ios") return;
	window.addEventListener(
		"scroll",
		() => {
			const page = document.documentElement;
			if (window.scrollY === 0 || page.scrollHeight > page.clientHeight) return;
			const field = document.activeElement;
			const shown = window.visualViewport?.height ?? window.innerHeight;
			if (
				field &&
				field !== document.body &&
				field.getBoundingClientRect().bottom + window.scrollY > shown
			)
				return;
			if (controlUnderStatusBar()) window.scrollTo(0, 0);
		},
		{ passive: true },
	);
}
