// Opening a KeePass database for import. Its key derivation runs with the file's own settings
// (up to a minute and a GiB), so it runs in a Worker of its own, spawned by the importing page
// per open and terminated after: the crypto host keeps answering unlock, autofill and sync, and
// the memory goes with the worker. Closing the page ends it, and a new open ends the last.

import type { KdbxRawEntry, OpenKdbxInput } from "@core/adapters/crypto";

export interface KdbxBytes {
	entries: KdbxRawEntry[];
	attachments: Uint8Array[];
}

function spawnKdbxWorker(): Worker {
	return new Worker(new URL("./kdbx-worker.ts", import.meta.url), { type: "module" });
}

/** The worker's answer, if it is one; its error message (a KDBX_* code) otherwise. */
function readReply(data: unknown): KdbxBytes {
	const d = (data ?? {}) as { error?: unknown; entries?: unknown; attachments?: unknown };
	if (typeof d.error === "string") throw new Error(d.error);
	if (
		!Array.isArray(d.entries) ||
		!Array.isArray(d.attachments) ||
		!d.attachments.every((a) => a instanceof Uint8Array)
	) {
		throw new Error("the KeePass worker gave an unreadable answer");
	}
	return { entries: d.entries as KdbxRawEntry[], attachments: d.attachments };
}

let current: { worker: Worker; stop: (reason: Error) => void } | null = null;

export function openKdbxInWorker(
	input: OpenKdbxInput,
	spawn: () => Worker = spawnKdbxWorker,
): Promise<KdbxBytes> {
	current?.stop(new Error("a newer KeePass database is being opened"));
	const worker = spawn();
	return new Promise<KdbxBytes>((resolve, reject) => {
		const end = () => {
			worker.terminate();
			if (current?.worker === worker) current = null;
		};
		const stop = (reason: Error) => {
			end();
			reject(reason);
		};
		current = { worker, stop };
		worker.onmessage = (e: MessageEvent) => {
			end();
			try {
				resolve(readReply(e.data));
			} catch (err) {
				reject(err);
			}
		};
		worker.onerror = (e) => {
			e.preventDefault();
			stop(new Error("the KeePass worker failed"));
		};
		worker.onmessageerror = () => stop(new Error("the KeePass worker gave an unreadable answer"));
		worker.postMessage(input);
	});
}
