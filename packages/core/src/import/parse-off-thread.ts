// Parsing an import off the page's thread. Every file format is parsed in a module worker spawned
// per file and ended after: a large or crafted file can't freeze the page (on the extension, every
// page of the add-on shares one thread), leaving the screen ends the parse, and the memory it took
// goes with the worker. Where a worker can't start at all, the file is parsed here as before.

import { parseImport } from "./index";
import { asParseFailure, ParseCrashed } from "./parse-failure";
import type { ImportParserContext, ImportProvider, ImportResult } from "./types";

export { ParseCrashed };

function spawnParseWorker(): Worker {
	return new Worker(new URL("./parse-worker.ts", import.meta.url), { type: "module" });
}

export function parseOffThread(
	provider: ImportProvider,
	raw: string | Uint8Array,
	context: ImportParserContext,
	signal?: AbortSignal,
	spawn: () => Worker = spawnParseWorker,
): Promise<ImportResult> {
	const inline = async () => {
		try {
			return await parseImport(provider, raw, context);
		} catch (err) {
			throw asParseFailure(err);
		}
	};
	if (typeof Worker === "undefined") return inline();
	let worker: Worker;
	try {
		worker = spawn();
	} catch {
		return inline();
	}
	return new Promise<ImportResult>((resolve, reject) => {
		let started = false;
		const end = () => {
			worker.terminate();
			signal?.removeEventListener("abort", abort);
		};
		const abort = () => {
			end();
			reject(new DOMException("The import was left", "AbortError"));
		};
		if (signal?.aborted) return abort();
		signal?.addEventListener("abort", abort, { once: true });

		worker.onmessage = (e: MessageEvent) => {
			const m = e.data;
			if (m?.ready === true) {
				started = true;
				return;
			}
			if (typeof m?.call === "number") {
				context.passkeyImportPkcs8(m.pkcs8).then(
					(result) => worker.postMessage({ call: m.call, result }),
					(err) => worker.postMessage({ call: m.call, error: String(err?.message ?? err) }),
				);
				return;
			}
			end();
			if (typeof m?.error === "string") reject(new Error(m.error));
			else if (m?.crashed === true) reject(new ParseCrashed("the file couldn't be parsed"));
			else resolve(m.result as ImportResult);
		};
		const crashed = () => {
			end();
			if (started) reject(new ParseCrashed("the import worker stopped"));
			else inline().then(resolve, reject);
		};
		worker.onerror = (e) => {
			e.preventDefault();
			crashed();
		};
		worker.onmessageerror = crashed;
		worker.postMessage({ provider, raw, identities: context.identities });
	});
}
