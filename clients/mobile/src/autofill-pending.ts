import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import type { PendingLogin } from "@core/index";

// The main-app side of the Android autofill "save login" handoff. The native AutofillService
// writes each captured credential to its own app-private file (Directory.Data, the same store
// the vault lives in) and launches the app; here we list them, and the app opens a prefilled
// add-login form for each in turn once the vault is unlocked. A capture's file is removed once
// the person has closed its form, so one still waiting, or in a form when the app locks or is
// killed, is offered again. iOS has no save flow, so the folder never exists there. See
// docs/mobile-port.md.
const DIR = Directory.Data;
const QUEUE = "autofill_pending_saves";
// What an older build wrote: one capture, alone.
const LEGACY = "autofill_pending_save.json";
/** A capture nobody has saved in this long is dropped: it holds a password in the clear. */
export const CAPTURE_TTL_MS = 24 * 60 * 60 * 1000;
/** A half-written capture older than this was left by a write that never finished. */
const STALE_WRITE_MS = 60 * 1000;

/** A captured sign-in on disk; `id` is its file. */
export interface PendingSave extends PendingLogin {
	id: string;
}

/** Every capture waiting, oldest first. A file that holds no capture is removed, so it can't
 * wedge every launch, as are a capture past CAPTURE_TTL_MS and a write that never finished. */
export async function pendingAutofillSaves(now = Date.now()): Promise<PendingSave[]> {
	const files = await Filesystem.readdir({ path: QUEUE, directory: DIR }).then(
		(r) => r.files.filter((f) => f.type === "file"),
		() => [],
	);
	// The writer names each `<ms>-<uuid>.tmp` and renames it to .json once it is whole.
	for (const f of files) {
		if (f.name.endsWith(".tmp") && !(now - Number.parseInt(f.name, 10) < STALE_WRITE_MS)) {
			await removePendingAutofillSave(`${QUEUE}/${f.name}`);
		}
	}
	const queued = files
		.filter((f) => f.name.endsWith(".json"))
		.map((f) => `${QUEUE}/${f.name}`)
		.sort();
	const legacy = await Filesystem.stat({ path: LEGACY, directory: DIR }).then(
		() => [LEGACY],
		() => [],
	);
	const out: PendingSave[] = [];
	for (const id of [...legacy, ...queued]) {
		let text: string;
		try {
			const r = await Filesystem.readFile({ path: id, directory: DIR, encoding: Encoding.UTF8 });
			text = r.data as string;
		} catch {
			continue; // Gone already, or not readable now: left for the next look.
		}
		const save = parseSave(id, text, now);
		if (save) out.push(save);
		else await removePendingAutofillSave(id);
	}
	return out;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

// An older build's `host` was a web host or an app's package with nothing saying which, so it
// only names the entry: a guessed scheme could tie the login to the wrong site.
function parseSave(id: string, text: string, now: number): PendingSave | null {
	try {
		const d = JSON.parse(text);
		if (typeof d?.password !== "string" || d.password.length === 0) return null;
		if (typeof d.at === "number" && now - d.at > CAPTURE_TTL_MS) return null;
		const url = str(d.url);
		const website = str(d.website);
		return {
			id,
			name: str(d.name) || str(d.host),
			url: /^(https|android|androidapp):\/\/./.test(url) ? url : "",
			...(website.startsWith("https://") ? { website } : {}),
			username: str(d.username),
			password: d.password,
		};
	} catch {
		return null;
	}
}

export async function removePendingAutofillSave(id: string): Promise<void> {
	await Filesystem.deleteFile({ path: id, directory: DIR }).catch(() => {});
}

/**
 * The captures the app is offered, one at a time. What is on disk is the truth, less any already
 * in a form: taking one drops it here at once, so a later look, or the app remounting, can't offer
 * it again. Its file goes once the person is done with its form, so a capture whose form a lock or
 * the app stopping took away is still on disk to offer again.
 */
export function createPendingSaves(
	io = { list: pendingAutofillSaves, remove: removePendingAutofillSave },
) {
	let queue: PendingSave[] = [];
	const taken = new Set<string>();
	const listeners = new Set<() => void>();
	const set = (next: PendingSave[]) => {
		queue = next;
		for (const fn of listeners) fn();
	};
	return {
		/** The capture to open next; the same object until it is taken. */
		next: (): PendingSave | undefined => queue[0],
		subscribe(fn: () => void): () => void {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		async refresh(): Promise<void> {
			const found = (await io.list()).filter((s) => !taken.has(s.id));
			set(found.map((s) => queue.find((q) => q.id === s.id) ?? s));
		},
		take(login: PendingLogin): void {
			const id = (login as PendingSave).id;
			taken.add(id);
			set(queue.filter((s) => s.id !== id));
		},
		done(login: PendingLogin): void {
			void io.remove((login as PendingSave).id);
		},
	};
}
