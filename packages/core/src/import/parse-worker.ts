// The import worker: parses one file and answers once. Spawned and ended by parse-off-thread.ts
// for every file. It holds no keys; its one crypto call is answered by the page.

import type { PasskeyImportResult } from "../adapters/crypto";
import { parseImport } from "./index";
import { asParseFailure, ParseCrashed } from "./parse-failure";
import type { ImportParserContext, ImportProvider } from "./types";

const calls = new Map<number, { resolve(v: PasskeyImportResult): void; reject(e: Error): void }>();
let nextCall = 0;

self.onmessage = async (e: MessageEvent) => {
	const m = e.data;
	if (typeof m?.call === "number") {
		const call = calls.get(m.call);
		calls.delete(m.call);
		if (typeof m.error === "string") call?.reject(new Error(m.error));
		else call?.resolve(m.result);
		return;
	}
	const job = m as { provider: ImportProvider; raw: string | Uint8Array; identities?: boolean };
	const context: ImportParserContext = {
		identities: job.identities,
		passkeyImportPkcs8: (pkcs8) =>
			new Promise((resolve, reject) => {
				const call = nextCall++;
				calls.set(call, { resolve, reject });
				self.postMessage({ call, pkcs8 });
			}),
	};
	try {
		self.postMessage({ result: await parseImport(job.provider, job.raw, context) });
	} catch (err) {
		const failure = asParseFailure(err);
		self.postMessage(
			failure instanceof ParseCrashed ? { crashed: true } : { error: failure.message },
		);
	}
};

// Loaded: from here on, a failure is the file's, not the worker's.
self.postMessage({ ready: true });
