import { App as CapacitorApp } from "@capacitor/app";
import { readAutoLockMinutes } from "@core/vault/auto-lock-minutes";
import { mobileCrypto } from "./adapters/crypto";
import { mobileStorage } from "./adapters/storage";
import {
	dropJoiningKey,
	lockForLifecycle,
	onVaultOpened,
	openVaults,
	setVaultOnScreen,
	vaultOnScreen,
} from "./adapters/vault-session";
import { decideLock, type LockDecision, type LockReason } from "./auto-lock-decision";

// Auto-lock honoring the user's "Auto-lock timeout" setting, which each vault may have its own of.
// For a positive one the vault has a timer, which only using it restarts: background time, and
// time spent in another vault, count as inactivity. "Never" (0) never locks; "Immediately" (-1)
// locks the vault the moment the app leaves the foreground (and on return). Foreground idle is
// caught by an interval.
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "touchstart"] as const;
const CHECK_INTERVAL_MS = 15_000;
// OS UI shown over the app (file picker, share sheet, camera permission prompt) takes it out
// of the foreground, which would trip "Immediately" auto-lock and drop whatever the user was
// mid-way through. armFilePickGrace() opens a short window in which that one
// background→foreground cycle is skipped; it's consumed on return, and the window itself is
// the backstop where the return leg never fires (an iOS system alert resigns active without
// ever entering the background).
const FILE_PICK_GRACE_MS = 120_000;

/** When each vault was last used. */
const lastUsed = new Map<string, number>();
let graceUntil = 0;

/** Keep the vault unlocked across the single background→foreground cycle a native file
 * picker causes. Called by the shell adapter right before a picker opens. */
export function armFilePickGrace(): void {
	keepUnlockedOnce(Date.now() + FILE_PICK_GRACE_MS);
}

/** Skip the lock for one trip out of the app that starts before `until`, as for a file picker,
 * but for as long as the user needs elsewhere (a pairing code being sent). 0 ends it. */
export function keepUnlockedOnce(until: number): void {
	graceUntil = until === 0 ? 0 : Math.max(graceUntil, until);
}

function bump(vaultId: string | null = vaultOnScreen()): void {
	if (vaultId) lastUsed.set(vaultId, Date.now());
}

/** The vault on the screen, which is the one being used from here. */
export function showVaultOnScreen(vaultId: string | null): void {
	setVaultOnScreen(vaultId);
	bump();
}

// `reason` distinguishes a foreground idle tick from leaving/returning to the app,
// which is what "Immediately" (-1) keys off.
async function maybeLock(reason: LockReason): Promise<void> {
	if (await mobileCrypto.isLocked()) return;
	const now = Date.now();
	const graceActive = now < graceUntil;
	const why = reason === "idle" ? "idle" : "away";
	const decide = async (idleMs: number, vaultId?: string) =>
		decideLock(reason, await readAutoLockMinutes(mobileStorage, vaultId), idleMs, graceActive);
	// The key a joining device was sent has no vault yet, and no timer: only "Immediately" ends it.
	const joining = await decide(0);
	const vaults: [id: string, decision: LockDecision][] = [];
	for (const id of await openVaults()) {
		if (!lastUsed.has(id)) lastUsed.set(id, now);
		vaults.push([id, await decide(now - (lastUsed.get(id) ?? now), id)]);
	}
	const all = [joining, ...vaults.map(([, decision]) => decision)];
	if (all.some((d) => d.bumpActivity)) bump();
	if (all.some((d) => d.consumeGrace)) graceUntil = 0;
	if (all.every((d) => d.lock)) return lockForLifecycle(why);
	if (joining.lock) await dropJoiningKey();
	for (const [id, { lock }] of vaults) if (lock) await lockForLifecycle(why, id);
}

/** Start inactivity tracking + auto-lock. Returns a cleanup function. */
export function startAutoLock(): () => void {
	const touched = () => bump();
	const offOpened = onVaultOpened((vaultId) => bump(vaultId ?? null));
	for (const e of ACTIVITY_EVENTS) {
		document.addEventListener(e, touched, { passive: true, capture: true });
	}
	const interval = setInterval(() => void maybeLock("idle"), CHECK_INTERVAL_MS);
	// Coming back from the background: check accumulated idle time (the interval is
	// suspended while backgrounded), and lock on return for "Immediately".
	const resume = CapacitorApp.addListener("resume", () => void maybeLock("returned"));
	// "Immediately" clears the key the moment the app leaves the foreground.
	const stateChange = CapacitorApp.addListener("appStateChange", ({ isActive }) => {
		if (!isActive) void maybeLock("left");
	});

	return () => {
		for (const e of ACTIVITY_EVENTS) {
			document.removeEventListener(e, touched, { capture: true });
		}
		offOpened();
		clearInterval(interval);
		void resume.then((h) => h.remove());
		void stateChange.then((h) => h.remove());
	};
}
