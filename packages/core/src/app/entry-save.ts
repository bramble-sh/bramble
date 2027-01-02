// The entry form's Save, for what acts on it from outside: Ctrl/Cmd+S presses it, and leaving the
// vault waits for the save it started. Registered functions rather than context, matching
// ./android-back.

let press: (() => void) | null = null;
const holds = new Set<Promise<boolean>>();

/** Registered by the form while it is mounted; null to clear. */
export function setPressSave(fn: (() => void) | null): void {
	press = fn;
}

/** Press the open form's Save; nothing with no form open. */
export function pressSave(): void {
	press?.();
}

/** Make leaveVault wait until the returned function says whether it may go ahead. */
export function holdLock(): (goAhead: boolean) => void {
	let release: (goAhead: boolean) => void = () => {};
	const hold = new Promise<boolean>((resolve) => {
		release = resolve;
	});
	holds.add(hold);
	void hold.then(() => holds.delete(hold));
	return release;
}

/** Whether a lock may go ahead, once nothing holds it. */
export async function lockMayGoAhead(): Promise<boolean> {
	return (await Promise.all(holds)).every(Boolean);
}

/** Lock the vault or switch to another, asked for by hand: a running save finishes first, as it
 * needs the key. False if it failed: the vault stays open on the form, the entry's only copy. */
export async function leaveVault(leave: () => Promise<void>): Promise<boolean> {
	if (!(await lockMayGoAhead())) return false;
	await leave();
	return true;
}
