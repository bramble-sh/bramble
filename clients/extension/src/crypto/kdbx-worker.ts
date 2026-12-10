// The KeePass worker: loads the vault wasm, opens one database, and answers once. Spawned and
// terminated by kdbx-open.ts for every open. It holds no vault keys.

interface KdbxWasm {
	default(input: { module_or_path: URL }): Promise<unknown>;
	open_kdbx4(
		file: Uint8Array,
		password: string,
		keyfile?: Uint8Array,
	): { entries: unknown[]; attachments: Uint8Array[] };
}

self.onmessage = async (
	e: MessageEvent<{ file: Uint8Array; password: string; keyfile?: Uint8Array }>,
) => {
	try {
		const base = self.location.origin;
		const wasm = (await import(
			/* @vite-ignore */ new URL("/wasm/vault_crypto.js", base).href
		)) as KdbxWasm;
		await wasm.default({ module_or_path: new URL("/wasm/vault_crypto_bg.wasm", base) });
		const { file, password, keyfile } = e.data;
		const opened = wasm.open_kdbx4(file, password, keyfile);
		self.postMessage(opened, { transfer: opened.attachments.map((a) => a.buffer) });
	} catch (err) {
		self.postMessage({ error: err instanceof Error ? err.message : String(err) });
	}
};
