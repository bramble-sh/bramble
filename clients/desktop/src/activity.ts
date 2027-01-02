import { invoke } from "@tauri-apps/api/core";

// Input reports for the shell's auto-lock clock (src-tauri/src/autolock.rs). The clock runs in
// Rust because a hidden webview's timers are throttled. Apart from ./auto-lock, which the
// quick-access panel has no use for.
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel"] as const;
const REPORT_EVERY_MS = 10_000;

/** Tell the shell about input in this window, at most once per 10 seconds. Only input the user
 * gave: a script can dispatch these events, but not trusted ones. */
export function reportActivity(target: EventTarget = document): () => void {
	let last = Number.NEGATIVE_INFINITY;
	const report = (e: Event) => {
		if (!e.isTrusted) return;
		const now = Date.now();
		if (now - last < REPORT_EVERY_MS) return;
		last = now;
		void invoke("autolock_touch").catch(() => {});
	};
	for (const e of ACTIVITY_EVENTS)
		target.addEventListener(e, report, { passive: true, capture: true });
	return () => {
		for (const e of ACTIVITY_EVENTS) target.removeEventListener(e, report, { capture: true });
	};
}
