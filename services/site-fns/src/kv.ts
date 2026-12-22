// The slice of a KV namespace website/functions uses (api/_cache.ts), kept in one JSON file so the
// last good answers outlive a restart. Writes go to a temporary file renamed into place.

import { readFile, rename, writeFile } from "node:fs/promises";

export type Kv = {
	get(key: string, type: "json"): Promise<unknown>;
	put(key: string, value: string): Promise<void>;
};

export async function fileKv(path: string): Promise<Kv> {
	let entries: Record<string, string> = {};
	try {
		entries = JSON.parse(await readFile(path, "utf8")) as Record<string, string>;
	} catch {}
	let writing = Promise.resolve();
	return {
		async get(key) {
			const value = entries[key];
			return value === undefined ? null : JSON.parse(value);
		},
		put(key, value) {
			entries[key] = value;
			const snapshot = JSON.stringify(entries);
			writing = writing.then(async () => {
				await writeFile(`${path}.tmp`, snapshot);
				await rename(`${path}.tmp`, path);
			});
			return writing;
		},
	};
}
