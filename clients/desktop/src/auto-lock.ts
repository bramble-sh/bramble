import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { markLocked, markUnlockedElsewhere } from "./adapters/vault-session";

// Input reports for the shell's auto-lock clock (src-tauri/src/autolock.rs). The clock runs in
// Rust because a hidden webview's timers are throttled.
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel"] as const;
const REPORT_EVERY_MS = 10_000;
const LOCKED_EVENT = "vault://auto-locked";
// The AutoFill extension unlocked a vault and handed the shell its key (autofill_session.rs).
const AUTOFILL_UNLOCKED_EVENT = "vault://autofill-unlocked";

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

/** The main window: report input, and take the shell's auto-lock, and an unlock in AutoFill, into
 * the app. */
export function startAutoLock(target: EventTarget = document): () => void {
	const stopReporting = reportActivity(target);
	const unlisten = [
		listen(LOCKED_EVENT, () => markLocked()),
		listen<string>(AUTOFILL_UNLOCKED_EVENT, (e) => markUnlockedElsewhere(e.payload)),
	];
	return () => {
		stopReporting();
		for (const off of unlisten) void off.then((f) => f());
	};
}
