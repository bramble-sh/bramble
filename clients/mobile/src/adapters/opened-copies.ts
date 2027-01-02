/** Decrypted copies of attachments live under here in the cache folder, and only here. */
export const OPEN_DIR = "open";

/** One vault's, so its closing deletes them and leaves another open vault's. Every vault's go when
 * the last one closes. */
export function openedCopiesOf(vaultId: string | undefined): string {
	return `${OPEN_DIR}/${vaultId ?? "none"}`;
}
