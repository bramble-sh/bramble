import { safeRequest } from "./lifecycle";

// The few stored values the content script follows: the text size and colours of the UI it draws,
// and whether an identity has reached this device's autofill. Extension storage is for the
// extension's own pages (background/page-settings.ts), so the background hands them over when
// asked, and pushes each change.

let settings: Record<string, unknown> = {};
let asked = false;
let pushed = false;
const followers: { key: string; onValue: (value: unknown) => void }[] = [];

function take(values: Record<string, unknown>): void {
	settings = values;
	for (const { key, onValue } of followers) onValue(settings[key]);
}

/** Ask for the values, once per script. Early, so they are here before anything is drawn. */
export function askPageSettings(): void {
	if (asked) return;
	asked = true;
	void safeRequest<{ ok: boolean; data?: Record<string, unknown> }>({
		type: "PAGE_SETTINGS",
	}).then((reply) => {
		// Not told: the next one to need them asks again.
		if (!reply?.ok) asked = false;
		// A push since is newer than this answer.
		else if (!pushed) take(reply.data ?? {});
	});
}

/** The background's push: every value, as stored now. */
export function pushPageSettings(values: Record<string, unknown> | undefined): void {
	pushed = true;
	take(values ?? {});
}

/** Call `onValue` with the value under `key`: now if it is here, and whenever it is told again. */
export function followPageSetting(key: string, onValue: (value: unknown) => void): void {
	followers.push({ key, onValue });
	if (key in settings) onValue(settings[key]);
}
