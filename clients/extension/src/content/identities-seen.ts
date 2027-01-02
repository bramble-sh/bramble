import { followPageSetting } from "./page-settings";

// Whether an identity has reached this device's autofill. The background sets the flag the first
// time one is indexed (browser-saving.ts, IDENTITY_AUTOFILL_SEEN); until then a page whose only
// fillable fields are a name or an address asks for no matches.

export const IDENTITIES_SEEN_KEY = "pref.identityAutofillSeen";

let seen = false;

/** Follow the flag. `onSeen` runs when it turns on while the page is open. Once per script. */
export function watchIdentitiesSeen(onSeen: () => void): void {
	followPageSetting(IDENTITIES_SEEN_KEY, (value) => {
		const was = seen;
		seen = value === true;
		if (seen && !was) onSeen();
	});
}

export function identitiesSeen(): boolean {
	return seen;
}
