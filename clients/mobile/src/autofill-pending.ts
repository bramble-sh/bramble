import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import type { PendingLogin } from "@core/index";

// The main-app side of the Android autofill "save login" handoff. The native AutofillService
// writes each captured credential to its own app-private file (Directory.Data, the same store
// the vault lives in) and launches the app; here we list them, and the app opens a prefilled
// add-login form for each in turn once the vault is unlocked. A capture's file is removed once
// its form is open, so one still waiting survives the app being killed. iOS has no save flow,
// so the folder never exists there. See docs/mobile-port.md.
const DIR = Directory.Data;
const QUEUE = "autofill_pending_saves";
// What an older build wrote: one capture, alone.
const LEGACY = "autofill_pending_save.json";

/** A captured sign-in on disk; `id` is its file. */
export interface PendingSave extends PendingLogin {
	id: string;
}

/** Every capture waiting, oldest first. A file that holds no capture is removed, so it can't
 * wedge every launch. */
export async function pendingAutofillSaves(): Promise<PendingSave[]> {
	const queued = await Filesystem.readdir({ path: QUEUE, directory: DIR }).then(
		({ files }) =>
			files
				.filter((f) => f.type === "file" && f.name.endsWith(".json"))
				.map((f) => `${QUEUE}/${f.name}`)
				.sort(),
		() => [] as string[],
	);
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
		const save = parseSave(id, text);
		if (save) out.push(save);
		else await removePendingAutofillSave(id);
	}
	return out;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

// An older build's `host` was a web host or an app's package with nothing saying which, so it
// only names the entry: a guessed scheme could tie the login to the wrong site.
function parseSave(id: string, text: string): PendingSave | null {
	try {
		const d = JSON.parse(text);
		if (typeof d?.password !== "string" || d.password.length === 0) return null;
		const url = str(d.url);
		return {
			id,
			name: str(d.name) || str(d.host),
			url: /^(https|androidapp):\/\/./.test(url) ? url : "",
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
 * in a form: taking one drops it here at once and removes its file, so a later look, or the app
 * remounting, can't offer it again.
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
			void io.remove(id);
		},
	};
}
