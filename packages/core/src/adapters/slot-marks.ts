/**
 * Where this device keeps a mark of each vault's unlock methods: the platform's protected store
 * (the OS credential store on desktop, the Keychain or Keystore on a phone), never beside the vault
 * file. Absent where there is no such store, and the mark is then not kept. See vault/slot-mark.
 */
export interface SlotMarkAdapter {
	/** The vault's mark, or null when none is kept. Rejects when the store can't be read. */
	get(vaultId: string): Promise<string | null>;
	set(vaultId: string, mark: string): Promise<void>;
	remove(vaultId: string): Promise<void>;
}
