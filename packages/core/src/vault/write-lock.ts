// One holder of a named lock at a time, across every context an app runs: an extension's popup,
// options page, offscreen document and background share Web Locks, being one origin. Where Web
// Locks are missing, a promise chain does the same within this context. Not reentrant: never take
// a lock again inside its own `run`.

/** How long to wait for another holder, and the error to give up with. */
export interface LockWait {
	ms: number;
	refused: () => Error;
}

/** A lock by this name: `run` waits for every earlier holder to finish, or with a `wait`, for that
 * long at most: then it never runs. Its own turn isn't timed. */
export function namedLock(name: string): <T>(run: () => Promise<T>, wait?: LockWait) => Promise<T> {
	let chain: Promise<unknown> = Promise.resolve();
	const take = <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
		const locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
		if (locks) {
			return (
				signal ? locks.request(name, { signal }, run) : locks.request(name, run)
			) as Promise<T>;
		}
		const next = chain.then(() => {
			signal?.throwIfAborted();
			return run();
		});
		chain = next.catch(() => {});
		return next;
	};
	return <T>(run: () => Promise<T>, wait?: LockWait): Promise<T> => {
		if (!wait) return take(run);
		return new Promise<T>((resolve, reject) => {
			const givenUp = new AbortController();
			const timer = setTimeout(() => {
				givenUp.abort();
				reject(wait.refused());
			}, wait.ms);
			take(() => {
				clearTimeout(timer);
				return run();
			}, givenUp.signal).then(resolve, reject);
		});
	};
}

/** One key change at a time, across windows. The write lock alone doesn't do it: Rotate secret and
 * Pair again put the sync group aside before their turn to write, and settle it after. A new master
 * password needs the group there, to tell the other devices of it. */
export const withKeyChangeLock = namedLock("bramble:key-change");

const vaultWrite = namedLock("bramble:vault-write");
let heldHere = 0;

/**
 * Where another process writes the same files (the desktop app and the command-line app share a
 * data dir), the platform's lock across processes. `acquire` waits for it and resolves with its
 * release. See docs/cli.md, "Sharing the desktop app's vaults".
 */
export interface ProcessWriteLock {
	acquire(): Promise<() => Promise<void>>;
}

let processLock: ProcessWriteLock | undefined;

/** Set once at startup by a platform whose files another process may write. */
export function setProcessWriteLock(lock: ProcessWriteLock | undefined): void {
	processLock = lock;
}

/**
 * One vault writer at a time: in this context, and, where the platform has set one, across
 * processes too, for the whole read-merge-write rather than only the final write. A `wait` is for
 * a save someone is watching, with a place to say it failed; anything else waits its turn.
 */
export function withVaultWriteLock<T>(run: () => Promise<T>, wait?: LockWait): Promise<T> {
	return vaultWrite(async () => {
		heldHere++;
		try {
			const release = await processLock?.acquire();
			try {
				return await run();
			} finally {
				await release?.();
			}
		} finally {
			heldHere--;
		}
	}, wait);
}

/** A writer in this context holds the lock, perhaps the caller: taking it here could wait on itself. */
export function vaultWriteLockHeldHere(): boolean {
	return heldHere > 0;
}
