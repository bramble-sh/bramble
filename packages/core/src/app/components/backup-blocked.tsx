import { plural, t } from "@lingui/core/macro";
import type { BackupBlocked } from "../../backup/archive";

// .tsx, not .ts: the Lingui macro transform only covers .tsx, and a macro in a .ts file
// silently interpolates without ever being extracted or translated.

/** Why a vault was not backed up, for a status line or a toast. Never partial: a backup that
 * cannot hold the whole vault is not made, so this is what the user sees instead. */
export function blockedMessage(blocked: BackupBlocked): string {
	if (blocked.reason === "two-factor") return twoFactorWaiting(blocked.need);
	return blocked.reason === "missing"
		? plural(blocked.count, {
				one: "Not backed up: # attachment isn't on this device yet. Backups resume once it arrives.",
				other:
					"Not backed up: # attachments aren't on this device yet. Backups resume once they arrive.",
			})
		: t`Not backed up: this vault's attachments can't be listed while it's locked. Unlock it once to resume.`;
}

/** What a backup that needs a second factor waits for. */
export function twoFactorWaiting(
	need: Extract<BackupBlocked, { reason: "two-factor" }>["need"],
): string {
	switch (need) {
		case "password":
			return t`Waiting: unlock once with your master password`;
		case "factor":
			return t`Waiting for a second factor`;
		case "no-password":
			return t`Waiting: this vault has no master password`;
	}
}
