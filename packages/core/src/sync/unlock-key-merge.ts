// How the settings merge treats a security key's record: a removal beats an add whatever the
// stamps say. Kept apart from vault/unlock-keys so the merge needs nothing of WebAuthn's.
// See docs/security-key-sync.md.

import { z } from "../zod";

const PREFIX = "unlockKey:";

export const unlockKeySetting = (slotIdB64: string): string => `${PREFIX}${slotIdB64}`;

export function isUnlockKeySetting(key: string): boolean {
	return key.startsWith(PREFIX);
}

/** The slot id an `unlockKey:` setting is for. */
export function unlockKeySlotId(key: string): string {
	return key.slice(PREFIX.length);
}

const RemovedSchema = z.object({ removed: z.literal(true) });
export const REMOVED = { removed: true } as const;

export function isRemovedUnlockKey(value: unknown): boolean {
	return RemovedSchema.safeParse(value).success;
}

/**
 * Whether `incoming` replaces `current` under an `unlockKey:` setting regardless of stamps: a key
 * removed anywhere stays removed, even when the add carries the higher stamp (a clock running
 * fast). Undefined leaves it to the stamps.
 */
export function unlockKeyPrecedence(
	key: string,
	incoming: unknown,
	current: unknown,
): boolean | undefined {
	if (!isUnlockKeySetting(key)) return undefined;
	const removedIn = isRemovedUnlockKey(incoming);
	const removedCur = isRemovedUnlockKey(current);
	return removedIn === removedCur ? undefined : removedIn;
}
