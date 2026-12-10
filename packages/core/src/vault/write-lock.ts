// One holder of a named lock at a time, across every context an app runs: an extension's popup,
// options page, offscreen document and background share Web Locks, being one origin. Where Web
// Locks are missing, a promise chain does the same within this context. Not reentrant: never take
// a lock again inside its own `run`.

/** A lock by this name: `run` waits for every earlier holder to finish. */
export function namedLock(name: string): <T>(run: () => Promise<T>) => Promise<T> {
	let chain: Promise<unknown> = Promise.resolve();
	return <T>(run: () => Promise<T>): Promise<T> => {
		const locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
		if (locks) return locks.request(name, run) as Promise<T>;
		const next = chain.then(run);
		chain = next.catch(() => {});
		return next;
	};
}

const vaultWrite = namedLock("bramble:vault-write");
let heldHere = 0;

/** One vault writer at a time. */
export function withVaultWriteLock<T>(run: () => Promise<T>): Promise<T> {
	return vaultWrite(async () => {
		heldHere++;
		try {
			return await run();
		} finally {
			heldHere--;
		}
	});
}

/** A writer in this context holds the lock, perhaps the caller: taking it here could wait on itself. */
export function vaultWriteLockHeldHere(): boolean {
	return heldHere > 0;
}
