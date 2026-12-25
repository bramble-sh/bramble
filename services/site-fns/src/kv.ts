// The slice of a KV namespace website/functions uses (api/_cache.ts), kept in one JSON file so the
// last good answers outlive a restart. Writes go to a temporary file renamed into place.

import { readFile, rename, writeFile } from "node:fs/promises";

export type Kv = {
	get(key: string, type: "json"): Promise<unknown>;
	put(key: string, value: string): Promise<void>;
};

export async function fileKv(path: string): Promise<Kv> {
	const entries: Record<string, string> = {};
	try {
		const kept: unknown = JSON.parse(await readFile(path, "utf8"));
		if (!kept || typeof kept !== "object" || Array.isArray(kept)) throw new Error("not an object");
		for (const [k, v] of Object.entries(kept)) if (typeof v === "string") entries[k] = v;
	} catch (err) {
		// None yet is the first start; anything else is worth saying, and starting empty is safe:
		// each answer is fetched again.
		if ((err as { code?: string }).code !== "ENOENT")
			console.error(`site-fns: ${path} unreadable, starting empty`);
	}
	let writing: Promise<void> = Promise.resolve();
	return {
		async get(key) {
			const value = entries[key];
			return value === undefined ? null : JSON.parse(value);
		},
		put(key, value) {
			entries[key] = value;
			const snapshot = JSON.stringify(entries);
			// A failed write is this put's to report, not every later one's.
			const next = writing
				.catch(() => {})
				.then(async () => {
					await writeFile(`${path}.tmp`, snapshot);
					await rename(`${path}.tmp`, path);
				});
			writing = next;
			return next;
		},
	};
}
