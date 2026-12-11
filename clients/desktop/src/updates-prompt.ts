// Tell the user about a new version, in a native dialog: checked when the app opens, then once a
// day for as long as it runs, since closing the window leaves it running for weeks.
//
// Distribution is a signed GitHub release, so nothing prompts anyone otherwise: a fix would reach
// only the people who thought to look in Settings. This is the one nudge, and it is deliberately
// a decision rather than an action — accepting downloads and RESTARTS the app, so it has to be
// asked rather than assumed.
//
// The decision is native, the progress is not. A system dialog cannot show a download, so
// accepting opens Settings on the Updates section and starts from there, where the percentage
// already has a home.

import { isCheckDue } from "@core/app/app-update";
import { updatePromptCopy, upToDateCopy } from "@core/app/update-prompt-copy";
import { getVersion } from "@tauri-apps/api/app";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { desktopStorage } from "./adapters/storage";
import { canSelfUpdate, desktopUpdates } from "./adapters/updates";
import { TICK_EVENT } from "./backup";

/** Long enough to be out of the way of launching and unlocking, short enough to still be this
 * session rather than a surprise ten minutes in. */
const DELAY_MS = 5000;

/** The version the user said "later" to, so the same one is not offered every launch. */
const DISMISSED_KEY = "updates.dismissedVersion";

/** When the last unasked check was answered. Saved only once any update it found has been offered,
 * so quitting before that does not lose it for a day. */
const CHECKED_KEY = "updates.checkedAt";

export function startUpdateChecks(): () => void {
	let checkedAt: number | undefined;
	let failedAt: number | undefined;
	/** Found, and waiting for the window to be in front: a dialog from a hidden app comes out of
	 * nowhere. */
	let held: string | null = null;
	let downloading = false;
	let busy = false;

	// One at a time: the dialog can sit open across many ticks.
	const run = async (work: () => Promise<void>) => {
		if (busy) return;
		busy = true;
		try {
			await work();
		} catch {
			// Nothing here is worth a dialog nobody asked for. Settings still has a Check button that
			// reports the reason.
		} finally {
			busy = false;
		}
	};

	const offerHeld = async () => {
		if (!held || downloading) return;
		const version = held;
		held = null;
		await desktopStorage.setMeta(CHECKED_KEY, checkedAt);
		// Asked once per version. Re-asking for something already declined is how a prompt teaches
		// people to dismiss it without reading.
		if ((await desktopStorage.getMeta<string>(DISMISSED_KEY)) === version) return;
		await offer(version);
	};

	const check = async () => {
		// Nothing to nudge about where a package manager owns this install: apt already keeps it
		// current, and the updater could not apply what the prompt offered.
		if (!canSelfUpdate()) return;
		// Turned off in Settings. Only the menu and the Settings button check after that, since
		// those are the user asking.
		if ((await desktopUpdates.checkOnLaunch?.()) === false) return;
		const last = checkedAt ?? (await desktopStorage.getMeta<number>(CHECKED_KEY));
		const now = Date.now();
		if (isCheckDue({ checkedAt: last }, now, failedAt)) {
			try {
				held = (await desktopUpdates.check())?.version ?? null;
				checkedAt = now;
				if (!held) await desktopStorage.setMeta(CHECKED_KEY, now);
			} catch {
				failedAt = now;
			}
		}
		if (await getCurrentWindow().isFocused()) await offerHeld();
	};

	const timer = setTimeout(() => void run(check), DELAY_MS);
	// The shell's tick rather than a timer here: a hidden window's timers are throttled.
	const tick = listen(TICK_EVENT, () => void run(check));
	// Only offers what is already found. Coming to the front never makes a request.
	const focus = getCurrentWindow().onFocusChanged(({ payload: focused }) => {
		if (focused) void run(offerHeld);
	});
	const offProgress = desktopUpdates.onProgress((fraction) => {
		downloading = fraction !== undefined;
	});
	return () => {
		clearTimeout(timer);
		void tick.then((off) => off());
		void focus.then((off) => off());
		offProgress();
	};
}

/**
 * The menu's "Check for Updates…".
 *
 * Unlike the unasked check this always answers, including when there is nothing: a check someone
 * asked for that says nothing is a check that looks broken. It also ignores the dismissal, since
 * asking again IS the point.
 */
export function listenForMenuUpdateCheck(): () => void {
	const stop = listen("check-for-updates", () => {
		void checkFromMenu().catch(async (e) => {
			// Reported here, unlike the unasked check: they asked, so the answer cannot be silence.
			await message(e instanceof Error ? e.message : String(e), {
				title: "Update check failed",
				kind: "error",
			}).catch(() => {});
		});
	});
	return () => {
		void stop.then((off) => off());
	};
}

async function checkFromMenu(): Promise<void> {
	const update = await desktopUpdates.check();
	if (update) return offer(update.version);
	const copy = upToDateCopy(await getVersion());
	await message(copy.body, { title: copy.title, kind: "info" });
}

async function offer(version: string): Promise<void> {
	// Localised from core, where the extractor can see it. The delay above outlasts the boot, so
	// the catalogs are loaded by now; updatePromptCopy answers in English if they somehow are not.
	const copy = updatePromptCopy(version);
	const accepted = await ask(copy.body, {
		title: copy.title,
		kind: "info",
		okLabel: copy.ok,
		cancelLabel: copy.cancel,
	});
	if (!accepted) {
		await desktopStorage.setMeta(DISMISSED_KEY, version);
		return;
	}

	// Somewhere to watch it happen. The same event the quick-access panel uses to open an entry,
	// so there is one way into this window's router rather than two.
	await emit("navigate", { href: "/settings?tab=about" });
	await desktopUpdates.install();
}
