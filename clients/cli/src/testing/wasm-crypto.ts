// The real crypto, for tests that open real vaults.

import { existsSync, readFileSync } from "node:fs";
import type { CryptoAdapter } from "@core/adapters/crypto";
import { buildCryptoAdapter } from "@core/adapters/crypto-wasm";
import type { VaultCrypto } from "@core/wasm";

const WASM_DIR = `${process.cwd()}/../extension/public/wasm`;

export async function wasmCrypto(): Promise<CryptoAdapter> {
	if (!existsSync(`${WASM_DIR}/vault_crypto.js`))
		throw new Error(`no WASM at ${WASM_DIR} (gitignored artifact): run \`pnpm run wasm:build\``);
	const mod = await import(`${WASM_DIR}/vault_crypto.js`);
	await mod.default({ module_or_path: readFileSync(`${WASM_DIR}/vault_crypto_bg.wasm`) });
	return buildCryptoAdapter(async () => mod as unknown as VaultCrypto);
}
