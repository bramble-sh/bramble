/** The rpID Bramble's own unlock keys are added under: a name with no pages, kept apart from the
 * website's. See docs/security-keys.md, "One rpID for every key". */
export const UNLOCK_RP_ID = "unlock.bramble.sh";
/** The one they were added under before, the website's. Those keys still unlock; no new key is made
 * under it. */
export const OLD_UNLOCK_RP_ID = "bramble.sh";

export function isUnlockRpId(rpId: string | null | undefined): boolean {
	return rpId === UNLOCK_RP_ID || rpId === OLD_UNLOCK_RP_ID;
}

/** Whether a page may never be answered for `rpId`: Bramble's own unlock keys live there. The same
 * rule is in the desktop, iOS and Android apps. See docs/macos-credential-provider.md. */
export function isReservedRpId(rpId: string): boolean {
	const id = rpId.endsWith(".") ? rpId.slice(0, -1) : rpId;
	return isUnlockRpId(id.toLowerCase());
}
